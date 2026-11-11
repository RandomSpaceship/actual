import { send } from '@actual-app/core/platform/client/connection';
import type {
  QueryDateRange,
  QueryGroupDimension,
} from '@actual-app/core/shared/formulas/customFunctions';
import * as monthUtils from '@actual-app/core/shared/months';
import type { ObjectExpression } from '@actual-app/core/shared/query';
import type { RuleConditionEntity } from '@actual-app/core/types/models';
import { isEqual } from 'es-toolkit/compat';
import { t } from 'i18next';

import { getAqlDateField, parseAqlConfig } from './aqlSource';
import type { ResolvedNamedFormula } from './resolveNamedFormulas';
import type { FormulaQueryConfig } from './resolveQuery';

// A filter on the transactions page. A filter with customName and queryFilter
// is an AQL filter, as the "Selected transactions" filter of the page.
export type TransactionsCondition =
  | RuleConditionEntity
  | { customName: string; queryFilter: ObjectExpression };

// The transactions of one part of a table result
export type TransactionsFilter = {
  // null: all dates
  dateRange: { start: string; end: string } | null;
  // All of them must match
  conditions: TransactionsCondition[];
};

// The transactions of each cell of a table result. A cell gets the
// transactions of the query that also match the filter of its row and the
// filter of its column.
export type FormulaSourceMap = {
  query: TransactionsFilter;
  // One for each table row. null: the row has no transactions of its own, for
  // example a header row.
  rows: Array<TransactionsFilter | null>;
  // One for each table column of a wide table. null: each column reads the
  // transactions of its row.
  columns: Array<TransactionsFilter | null> | null;
  // The rows have all of the transactions of the query. A query with a limit
  // can stop before the end, and FILTER or TAKE can remove rows.
  isComplete: boolean;
  // Each row has all of its columns, one time. CHOOSECOLS can remove columns.
  hasAllColumns: boolean;
};

// The rows and columns of one source function call, before the formula runs
export type FormulaSourceRows = Omit<
  FormulaSourceMap,
  'query' | 'hasAllColumns'
>;

// The functions that give a table with one row (and column) for each group
// of transactions
const sourceFunctionNames = new Set([
  'QUERY_GROUP',
  'QUERY_GROUP_COUNT',
  'QUERY_PIVOT',
  'QUERY_PIVOT_COUNT',
  'QUERY_TABLE',
]);

// The functions that give some of the rows and columns of their first
// argument, in the same or a different order, and do not change the cells
const cellKeepingFunctionNames = new Set([
  'SORT',
  'FILTER',
  'TAKE',
  'DROP',
  'CHOOSEROWS',
  'CHOOSECOLS',
]);

export function combineTransactionsFilters(
  ...filters: Array<TransactionsFilter | null>
): TransactionsFilter {
  const presentFilters = filters.filter(filter => filter !== null);
  const dateRanges = presentFilters.flatMap(filter =>
    filter.dateRange ? [filter.dateRange] : [],
  );
  return {
    // The dates are YYYY-MM-DD, so text order is date order
    dateRange:
      dateRanges.length > 0
        ? {
            start: dateRanges
              .map(range => range.start)
              .reduce((a, b) => (a > b ? a : b)),
            end: dateRanges
              .map(range => range.end)
              .reduce((a, b) => (a < b ? a : b)),
          }
        : null,
    conditions: presentFilters.flatMap(filter => filter.conditions),
  };
}

// null: the cell has no transactions, for example a header cell
export function getCellTransactionsFilter(
  sourceMap: FormulaSourceMap,
  rowIndex: number,
  columnIndex: number,
): TransactionsFilter | null {
  const rowFilter = sourceMap.rows[rowIndex] ?? null;
  if (!sourceMap.columns) {
    return rowFilter && combineTransactionsFilters(sourceMap.query, rowFilter);
  }
  const columnFilter = sourceMap.columns[columnIndex] ?? null;
  if (!rowFilter && !columnFilter) return null;
  return combineTransactionsFilters(sourceMap.query, rowFilter, columnFilter);
}

// The transactions of a chart value, which can add up more than one cell.
// The cells must be in the value column of a long table. Their transactions
// are the ones that match the conditions that all of their rows have. Thus no
// other row can have all of these conditions, or it would add its
// transactions too. null: the cells have no shared filter.
export function getCellsTransactionsFilter(
  sourceMap: FormulaSourceMap,
  cells: Array<{ rowIndex: number; columnIndex: number }>,
): TransactionsFilter | null {
  if (cells.length === 1) {
    const [{ rowIndex, columnIndex }] = cells;
    return getCellTransactionsFilter(sourceMap, rowIndex, columnIndex);
  }
  if (cells.length === 0 || sourceMap.columns || !sourceMap.isComplete) {
    return null;
  }
  const rowIndexes = new Set(cells.map(cell => cell.rowIndex));
  const rowFilters = [...rowIndexes].map(
    rowIndex => sourceMap.rows[rowIndex] ?? null,
  );
  const [firstFilter, ...otherFilters] = rowFilters;
  if (!firstFilter || otherFilters.some(filter => filter === null)) {
    return null;
  }
  const hasCondition = (
    filter: TransactionsFilter,
    condition: TransactionsCondition,
  ) => filter.conditions.some(other => isEqual(other, condition));
  const sharedConditions = firstFilter.conditions.filter(condition =>
    otherFilters.every(filter => filter && hasCondition(filter, condition)),
  );
  // Rows with different periods do not share a date range
  const sharedDateRange = otherFilters.every(filter =>
    isEqual(filter?.dateRange, firstFilter.dateRange),
  )
    ? firstFilter.dateRange
    : null;

  const isMatchedByOtherRow = sourceMap.rows.some(
    (filter, rowIndex) =>
      filter !== null &&
      !rowIndexes.has(rowIndex) &&
      sharedConditions.every(condition => hasCondition(filter, condition)) &&
      (sharedDateRange === null ||
        filter.dateRange === null ||
        isEqual(filter.dateRange, sharedDateRange)),
  );
  if (isMatchedByOtherRow) return null;
  return combineTransactionsFilters(sourceMap.query, {
    dateRange: sharedDateRange,
    conditions: sharedConditions,
  });
}

// For the total of a row
export function getRowTransactionsFilter(
  sourceMap: FormulaSourceMap,
  rowIndex: number,
): TransactionsFilter | null {
  if (!sourceMap.hasAllColumns) return null;
  const rowFilter = sourceMap.rows[rowIndex] ?? null;
  return rowFilter && combineTransactionsFilters(sourceMap.query, rowFilter);
}

// For the total of a column
export function getColumnTransactionsFilter(
  sourceMap: FormulaSourceMap,
  columnIndex: number,
): TransactionsFilter | null {
  if (!sourceMap.isComplete) return null;
  if (!sourceMap.columns) return sourceMap.query;
  const columnFilter = sourceMap.columns[columnIndex] ?? null;
  return (
    columnFilter && combineTransactionsFilters(sourceMap.query, columnFilter)
  );
}

// For the total of all of the table
export function getTableTransactionsFilter(
  sourceMap: FormulaSourceMap,
): TransactionsFilter | null {
  return sourceMap.isComplete && sourceMap.hasAllColumns
    ? sourceMap.query
    : null;
}

// A part of the table view. The row and column indexes are in the full table,
// with the header row.
export type FormulaTableClickTarget =
  | { kind: 'cell'; rowIndex: number; columnIndex: number }
  // A cell of the header row, when the first table row is the header
  | { kind: 'header'; columnIndex: number }
  | { kind: 'row-total'; rowIndex: number }
  | { kind: 'column-total'; columnIndex: number }
  | { kind: 'grand-total' };

// The transactions of a part of the table view. A value cell gives its cell,
// a label cell its row (its column has no filter), a header cell its column
// and a total its row, its column or the query. null: nothing opens.
export function getTableClickFilter(
  sourceMap: FormulaSourceMap,
  target: FormulaTableClickTarget,
): TransactionsFilter | null {
  switch (target.kind) {
    case 'cell':
      return getCellTransactionsFilter(
        sourceMap,
        target.rowIndex,
        target.columnIndex,
      );
    case 'header':
      // A first row with transactions is a data row that shows as the header
      if (sourceMap.rows[0] !== null || !sourceMap.columns) return null;
      return getCellTransactionsFilter(sourceMap, 0, target.columnIndex);
    case 'row-total':
      return getRowTransactionsFilter(sourceMap, target.rowIndex);
    case 'column-total':
      return getColumnTransactionsFilter(sourceMap, target.columnIndex);
    case 'grand-total':
      return getTableTransactionsFilter(sourceMap);
    default: {
      const unknownTarget: never = target;
      throw new Error(`Unknown target ${JSON.stringify(unknownTarget)}`);
    }
  }
}

// The filters for the transactions page
export function toFilterConditions(
  filter: TransactionsFilter,
): TransactionsCondition[] {
  if (!filter.dateRange) return filter.conditions;
  return [
    ...filter.conditions,
    {
      field: 'date',
      op: 'gte',
      value: filter.dateRange.start,
      type: 'date',
    },
    {
      field: 'date',
      op: 'lte',
      value: filter.dateRange.end,
      type: 'date',
    },
  ];
}

// The transactions of one key of a QUERY_GROUP or QUERY_PIVOT dimension. The
// key of a transaction without the field is ''.
export function getDimensionTransactionsFilter(
  dimension: QueryGroupDimension,
  key: string,
): TransactionsFilter {
  const toFilter = (condition: TransactionsCondition): TransactionsFilter => ({
    dateRange: null,
    conditions: [condition],
  });
  const toDateRange = (start: string, end: string): TransactionsFilter => ({
    dateRange: { start, end },
    conditions: [],
  });

  switch (dimension) {
    case 'day':
      return toDateRange(key, key);
    case 'week':
      return toDateRange(key, monthUtils.addDays(key, 6));
    case 'month':
      return toDateRange(
        monthUtils.firstDayOfMonth(key),
        monthUtils.lastDayOfMonth(key),
      );
    case 'quarter':
      return toDateRange(
        monthUtils.firstDayOfMonth(key),
        monthUtils.lastDayOfMonth(monthUtils.addMonths(key, 2)),
      );
    case 'year':
      return toDateRange(`${key}-01-01`, `${key}-12-31`);
    case 'category':
    case 'category_group':
      if (key === '') {
        return toFilter({
          customName: t('Category: {{name}}', { name: t('Uncategorized') }),
          // A split parent has no category, but its children do
          queryFilter: { category: null, is_parent: false },
        });
      }
      return toFilter(
        dimension === 'category'
          ? { field: 'category', op: 'is', value: key, type: 'id' }
          : { field: 'category_group', op: 'is', value: key, type: 'id' },
      );
    case 'payee':
      if (key === '') {
        return toFilter({
          customName: t('Payee: {{name}}', { name: t('No payee') }),
          queryFilter: { payee: null },
        });
      }
      return toFilter({ field: 'payee', op: 'is', value: key, type: 'id' });
    case 'account':
      return toFilter({ field: 'account', op: 'is', value: key, type: 'id' });
    default: {
      const unknownDimension: never = dimension;
      throw new Error(`Unknown dimension ${String(unknownDimension)}`);
    }
  }
}

// The transactions of a query. null: the query does not read transactions.
// The transactions page joins its filters with "and", so the conditions of an
// "or" query become one AQL filter.
export async function getQueryTransactionsFilter(
  queryName: string,
  config: FormulaQueryConfig,
  dateRange: QueryDateRange | null,
): Promise<TransactionsFilter | null> {
  const filterDateRange = dateRange
    ? { start: dateRange.start, end: dateRange.end }
    : null;
  const queryChipName = t('Query: {{name}}', { name: queryName });

  if (config.aql) {
    const parsed = parseAqlConfig(config.aql);
    if (parsed.table !== 'transactions') return null;
    // The transactions page has no other date field
    const dateField = getAqlDateField(config.aql);
    if (dateRange && dateField !== 'date') return null;
    const filters = parsed.query.state.filterExpressions;
    return {
      dateRange: filterDateRange,
      conditions:
        filters.length > 0
          ? [{ customName: queryChipName, queryFilter: { $and: [...filters] } }]
          : [],
    };
  }

  const conditions = config.conditions ?? [];
  if (config.conditionsOp !== 'or' || conditions.length < 2) {
    return { dateRange: filterDateRange, conditions };
  }
  const { filters } = await send('make-filters-from-conditions', {
    conditions,
  });
  return {
    dateRange: filterDateRange,
    conditions: [{ customName: queryChipName, queryFilter: { $or: filters } }],
  };
}

// The source function call of a formula, for example
// =QUERY_GROUP("spending", "category"). The call can be the first argument of
// functions that keep the cells, as in =SORT(QUERY_GROUP("spending",
// "category"), 2, -1). A name of a named formula gives the call of that named
// formula. null: the cells can come from more than one place, or the formula
// can change them.
export type SourceCall = {
  functionName: string;
  // The call alone, as a formula
  formula: string;
  // Functions around the call can remove or move rows and columns
  isWrapped: boolean;
};

export function getSourceCall(
  formula: string,
  namedFormulas: ResolvedNamedFormula[],
  // Upper case. A named formula cannot use itself, but stop a loop all the same.
  followedNames: ReadonlySet<string> = new Set(),
): SourceCall | null {
  const body = formula.replace(/^\s*=/, '').trim();

  const namedFormulaName = body.match(/^[A-Za-z_][\w.]*$/)?.[0];
  if (namedFormulaName !== undefined) {
    const upperName = namedFormulaName.toUpperCase();
    // A formula can name a named formula that is not there
    const namedFormula = namedFormulas.find(
      candidate => candidate.name.toUpperCase() === upperName,
    );
    if (!namedFormula || followedNames.has(upperName)) return null;
    return getSourceCall(
      namedFormula.formula,
      namedFormulas,
      new Set([...followedNames, upperName]),
    );
  }

  const call = body.match(/^([A-Za-z_][\w.]*)\s*\(/);
  if (!call) return null;
  const functionName = call[1].toUpperCase();
  const callEnd = findCallEnd(body, call[0].length);
  if (callEnd === null || body.slice(callEnd + 1).trim() !== '') return null;

  if (sourceFunctionNames.has(functionName)) {
    return { functionName, formula: `=${body}`, isWrapped: false };
  }
  if (!cellKeepingFunctionNames.has(functionName)) return null;
  // The other arguments only select or sort, so they can be any formula
  const [firstArgument] = splitArguments(body.slice(call[0].length, callEnd));
  if (!firstArgument?.trim()) return null;
  const innerCall = getSourceCall(firstArgument, namedFormulas, followedNames);
  return innerCall && { ...innerCall, isWrapped: true };
}

// The functions of a single value that the value can open the transactions
// of. COUNT and AVERAGE open the same transactions as SUM, so the filtered
// balance is not the value. MIN and MAX open the cells with the value.
const aggregateFunctionNames = [
  'SUM',
  'COUNT',
  'AVERAGE',
  'MIN',
  'MAX',
] as const;
export type AggregateFunctionName = (typeof aggregateFunctionNames)[number];

// A formula of one value from transactions. null: the value can come from
// more than one place.
export type ValueCall =
  // QUERY or QUERY_COUNT of a query name in quotes
  | { kind: 'query'; queryName: string }
  // One of aggregateFunctionNames, of a table that getSourceCall can follow
  | {
      kind: 'aggregate';
      functionName: AggregateFunctionName;
      argument: string;
    };

export function getValueCall(
  formula: string,
  namedFormulas: ResolvedNamedFormula[],
  // Upper case
  followedNames: ReadonlySet<string> = new Set(),
): ValueCall | null {
  const body = formula.replace(/^\s*=/, '').trim();

  const namedFormulaName = body.match(/^[A-Za-z_][\w.]*$/)?.[0];
  if (namedFormulaName !== undefined) {
    const upperName = namedFormulaName.toUpperCase();
    const namedFormula = namedFormulas.find(
      candidate => candidate.name.toUpperCase() === upperName,
    );
    if (!namedFormula || followedNames.has(upperName)) return null;
    return getValueCall(
      namedFormula.formula,
      namedFormulas,
      new Set([...followedNames, upperName]),
    );
  }

  const call = body.match(/^([A-Za-z_][\w.]*)\s*\(/);
  if (!call) return null;
  const functionName = call[1].toUpperCase();
  const callEnd = findCallEnd(body, call[0].length);
  if (callEnd === null || body.slice(callEnd + 1).trim() !== '') return null;
  const argumentTexts = splitArguments(body.slice(call[0].length, callEnd));
  if (argumentTexts.length !== 1) return null;
  const argument = argumentTexts[0].trim();

  if (functionName === 'QUERY' || functionName === 'QUERY_COUNT') {
    const quotedName = argument.match(/^"((?:[^"]|"")*)"$/);
    return quotedName
      ? { kind: 'query', queryName: quotedName[1].replaceAll('""', '"') }
      : null;
  }
  const aggregateName = aggregateFunctionNames.find(
    name => name === functionName,
  );
  if (
    !aggregateName ||
    !getSourceCall(argument, namedFormulas, followedNames)
  ) {
    return null;
  }
  return { kind: 'aggregate', functionName: aggregateName, argument };
}

// The transactions of a single value of an aggregate function, from the
// table of its argument. null: a number cell has no transactions.
export async function getAggregateTransactionsFilter(
  functionName: AggregateFunctionName,
  value: unknown,
  table: TableValues,
  sourceMap: FormulaSourceMap,
): Promise<TransactionsFilter | null> {
  // As in Excel, the functions use only the numbers of a table
  const cells = table.flatMap((row, rowIndex) =>
    row.flatMap((cell, columnIndex) =>
      typeof cell === 'number' &&
      (functionName !== 'MIN' && functionName !== 'MAX' ? true : cell === value)
        ? [{ rowIndex, columnIndex }]
        : [],
    ),
  );
  if (cells.length === 0) return null;

  const cellFilters: TransactionsFilter[] = [];
  for (const { rowIndex, columnIndex } of cells) {
    const rowFilter = sourceMap.rows[rowIndex] ?? null;
    const columnFilter = sourceMap.columns?.[columnIndex] ?? null;
    if (!rowFilter && !columnFilter) return null;
    const cellFilter = combineTransactionsFilters(rowFilter, columnFilter);
    if (!cellFilters.some(other => isEqual(other, cellFilter))) {
      cellFilters.push(cellFilter);
    }
  }

  const isAllOfTable =
    functionName !== 'MIN' &&
    functionName !== 'MAX' &&
    sourceMap.isComplete &&
    sourceMap.hasAllColumns;
  if (isAllOfTable) return sourceMap.query;
  if (cellFilters.length === 1) {
    return combineTransactionsFilters(sourceMap.query, cellFilters[0]);
  }

  // The transactions page joins its filters with "and", so the cells become
  // one AQL filter
  const cellQueryFilters: ObjectExpression[] = [];
  for (const cellFilter of cellFilters) {
    const ruleConditions = cellFilter.conditions.filter(
      condition => !('queryFilter' in condition),
    );
    const { filters } =
      ruleConditions.length > 0
        ? await send('make-filters-from-conditions', {
            conditions: ruleConditions,
          })
        : { filters: [] };
    cellQueryFilters.push({
      $and: [
        ...(cellFilter.dateRange
          ? [
              { date: { $gte: cellFilter.dateRange.start } },
              { date: { $lte: cellFilter.dateRange.end } },
            ]
          : []),
        ...filters,
        ...cellFilter.conditions.flatMap(condition =>
          'queryFilter' in condition ? [condition.queryFilter] : [],
        ),
      ],
    });
  }
  return {
    dateRange: sourceMap.query.dateRange,
    conditions: [
      ...sourceMap.query.conditions,
      {
        customName: t('{{function}} cells', { function: functionName }),
        queryFilter: { $or: cellQueryFilters },
      },
    ],
  };
}

// The arguments of a call, without the brackets. Commas in text, in
// brackets and in array braces are not separators.
function splitArguments(text: string): string[] {
  const argumentTexts: string[] = [];
  let depth = 0;
  let isInText = false;
  let argumentStart = 0;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (character === '"') {
      isInText = !isInText;
    } else if (isInText) {
      continue;
    } else if (character === '(' || character === '{') {
      depth++;
    } else if (character === ')' || character === '}') {
      depth--;
    } else if (character === ',' && depth === 0) {
      argumentTexts.push(text.slice(argumentStart, index));
      argumentStart = index + 1;
    }
  }
  argumentTexts.push(text.slice(argumentStart));
  return argumentTexts;
}

type TableValues = ReadonlyArray<ReadonlyArray<unknown>>;

// The source map of a table that the functions of getSourceCall made from
// the table of the source call. Each table column must have the cells of one
// source column, and each table row the cells of one source row. null: a
// column or a row matches no source column or row, or more than one.
export function mapPickedTable(
  table: TableValues,
  sourceTable: TableValues,
  sourceMap: FormulaSourceMap,
): FormulaSourceMap | null {
  const getCell = (
    values: TableValues,
    rowIndex: number,
    columnIndex: number,
  ) => values[rowIndex]?.[columnIndex] ?? null;
  const getColumnCount = (values: TableValues) =>
    Math.max(0, ...values.map(row => row.length));
  const columnCount = getColumnCount(table);
  const sourceColumnCount = getColumnCount(sourceTable);

  const sourceColumnValues = Array.from(
    { length: sourceColumnCount },
    (_, sourceColumnIndex) =>
      new Set(
        sourceTable.map((_row, sourceRowIndex) =>
          getCell(sourceTable, sourceRowIndex, sourceColumnIndex),
        ),
      ),
  );
  const columnSources: number[] = [];
  for (let columnIndex = 0; columnIndex < columnCount; columnIndex++) {
    const candidates = sourceColumnValues.flatMap(
      (values, sourceColumnIndex) =>
        table.every((_row, rowIndex) =>
          values.has(getCell(table, rowIndex, columnIndex)),
        )
          ? [sourceColumnIndex]
          : [],
    );
    if (candidates.length !== 1) return null;
    columnSources.push(candidates[0]);
  }

  // The source rows of each set of cells, in the order of the table columns
  const getRowKey = (
    values: TableValues,
    rowIndex: number,
    columnIndexes: number[],
  ) =>
    JSON.stringify(
      columnIndexes.map(columnIndex => getCell(values, rowIndex, columnIndex)),
    );
  const sourceRowsByKey = new Map<string, number[]>();
  sourceTable.forEach((_row, sourceRowIndex) => {
    const key = getRowKey(sourceTable, sourceRowIndex, columnSources);
    sourceRowsByKey.set(key, [
      ...(sourceRowsByKey.get(key) ?? []),
      sourceRowIndex,
    ]);
  });
  const allColumnIndexes = Array.from(
    { length: columnCount },
    (_, index) => index,
  );
  const rowSources: number[] = [];
  for (let rowIndex = 0; rowIndex < table.length; rowIndex++) {
    const candidates =
      sourceRowsByKey.get(getRowKey(table, rowIndex, allColumnIndexes)) ?? [];
    if (candidates.length !== 1) return null;
    rowSources.push(candidates[0]);
  }

  // Each source row or column with transactions is there one time, and no
  // other source row or column is there more than one time
  const hasEachOneTime = (
    sources: number[],
    sourceCount: number,
    isNeeded: (sourceIndex: number) => boolean,
  ) => {
    const counts = new Map<number, number>();
    sources.forEach(source =>
      counts.set(source, (counts.get(source) ?? 0) + 1),
    );
    return Array.from(
      { length: sourceCount },
      (_, sourceIndex) => sourceIndex,
    ).every(sourceIndex => {
      const count = counts.get(sourceIndex) ?? 0;
      return count === 1 || (count === 0 && !isNeeded(sourceIndex));
    });
  };
  const { columns } = sourceMap;
  return {
    query: sourceMap.query,
    rows: rowSources.map(
      sourceRowIndex => sourceMap.rows[sourceRowIndex] ?? null,
    ),
    columns:
      columns &&
      columnSources.map(
        sourceColumnIndex => columns[sourceColumnIndex] ?? null,
      ),
    isComplete:
      sourceMap.isComplete &&
      hasEachOneTime(
        rowSources,
        sourceTable.length,
        sourceRowIndex => sourceMap.rows[sourceRowIndex] != null,
      ),
    // In a long table each column reads the transactions of its row, so a
    // row total needs all of them
    hasAllColumns:
      sourceMap.hasAllColumns &&
      hasEachOneTime(
        columnSources,
        sourceColumnCount,
        sourceColumnIndex => !columns || columns[sourceColumnIndex] != null,
      ),
  };
}

// The position of the ")" that closes the call, or null. Text in quotes
// can have brackets, and "" is a quote in the text.
function findCallEnd(text: string, start: number): number | null {
  let depth = 1;
  let isInText = false;
  for (let index = start; index < text.length; index++) {
    const character = text[index];
    if (character === '"') {
      isInText = !isInText;
    } else if (!isInText && character === '(') {
      depth++;
    } else if (!isInText && character === ')') {
      depth--;
      if (depth === 0) return index;
    }
  }
  return null;
}
