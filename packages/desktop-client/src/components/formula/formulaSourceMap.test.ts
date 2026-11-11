import { send } from '@actual-app/core/platform/client/connection';
import type { RuleConditionEntity } from '@actual-app/core/types/models';
import { describe, expect, it, vi } from 'vitest';

import {
  combineTransactionsFilters,
  getQueryTransactionsFilter,
  getSourceCall,
  getTableClickFilter,
  getValueCall,
  mapPickedTable,
  toFilterConditions,
} from './formulaSourceMap';
import type { FormulaSourceMap, TransactionsFilter } from './formulaSourceMap';

vi.mock('@actual-app/core/platform/client/connection', () => ({
  send: vi.fn(),
}));

describe('getSourceCall', () => {
  const functionOf = (
    formula: string,
    namedFormulas: Parameters<typeof getSourceCall>[1] = [],
  ) => getSourceCall(formula, namedFormulas)?.functionName ?? null;

  it('gives the call of a formula that is one call', () => {
    expect(getSourceCall('=QUERY_GROUP("a", "category")', [])).toEqual({
      functionName: 'QUERY_GROUP',
      formula: '=QUERY_GROUP("a", "category")',
      isWrapped: false,
    });
    expect(functionOf(' = query_table("a", TRUE())')).toBe('QUERY_TABLE');
    // Brackets and quotes in the text of an argument
    expect(functionOf('=QUERY_GROUP("a ("" b", "payee")')).toBe('QUERY_GROUP');
  });

  it('follows the first argument of functions that keep the cells', () => {
    expect(
      getSourceCall(
        '=TAKE(SORT(FILTER(QUERY_GROUP("a, (b", "category"), {1, 0}), 2, -1), 5)',
        [],
      ),
    ).toEqual({
      functionName: 'QUERY_GROUP',
      formula: '=QUERY_GROUP("a, (b", "category")',
      isWrapped: true,
    });
    expect(
      functionOf('=chooseCols(QUERY_PIVOT("a", "category", , "month"), 1, 3)'),
    ).toBe('QUERY_PIVOT');
  });

  it('gives null when the cells can come from more than one place or change', () => {
    for (const formula of [
      '=QUERY_GROUP("a", "category") & "x"',
      '=SORT(QUERY_GROUP("a", "category") * 2)',
      '=SORT(ROUND(QUERY_GROUP("a", "category")))',
      '=TRANSPOSE(QUERY_GROUP("a", "category"))',
      '=SORT(QUERY_GROUP("a", "category")) + 1',
      '=QUERY("a")',
      '=SORT()',
      '=QUERY_GROUP("a", "category"',
    ]) {
      expect(functionOf(formula)).toBeNull();
    }
  });

  it('follows named formulas', () => {
    const namedFormulas = [
      {
        name: 'Spending',
        formula: '=QUERY_PIVOT("a", "category", , "month")',
        uses: [],
      },
      { name: 'Sorted', formula: '=SORT(Spending, 2)', uses: ['Spending'] },
      { name: 'Doubled', formula: '=Spending * 2', uses: ['Spending'] },
      { name: 'Loop', formula: '=SORT(Loop)', uses: ['Loop'] },
    ];
    expect(getSourceCall('=spending', namedFormulas)).toEqual({
      functionName: 'QUERY_PIVOT',
      formula: '=QUERY_PIVOT("a", "category", , "month")',
      isWrapped: false,
    });
    expect(getSourceCall('=TAKE(Sorted, 3)', namedFormulas)).toMatchObject({
      functionName: 'QUERY_PIVOT',
      isWrapped: true,
    });
    expect(functionOf('=Doubled', namedFormulas)).toBeNull();
    expect(functionOf('=Loop', namedFormulas)).toBeNull();
    expect(functionOf('=Unknown', namedFormulas)).toBeNull();
  });
});

describe('getValueCall', () => {
  it('gives a query in quotes', () => {
    expect(getValueCall('=QUERY("a ""b""")', [])).toEqual({
      kind: 'query',
      queryName: 'a "b"',
    });
    expect(getValueCall('=query_count( "a" )', [])).toEqual({
      kind: 'query',
      queryName: 'a',
    });
  });

  it('gives an aggregate of a table that can be followed', () => {
    expect(
      getValueCall('=MAX(TAKE(QUERY_GROUP("a", "category"), 3))', []),
    ).toEqual({
      kind: 'aggregate',
      functionName: 'MAX',
      argument: 'TAKE(QUERY_GROUP("a", "category"), 3)',
    });
  });

  it('follows named formulas', () => {
    const namedFormulas = [
      { name: 'Total', formula: '=SUM(Spending)', uses: ['Spending'] },
      {
        name: 'Spending',
        formula: '=QUERY_GROUP("a", "category")',
        uses: [],
      },
    ];
    expect(getValueCall('=total', namedFormulas)).toEqual({
      kind: 'aggregate',
      functionName: 'SUM',
      argument: 'Spending',
    });
  });

  it('gives null for other formulas', () => {
    for (const formula of [
      '=QUERY(A1)',
      '=QUERY("a") + QUERY("b")',
      '=SUM(QUERY_GROUP("a", "category"), 1)',
      '=SUM(QUERY_GROUP("a", "category") * 2)',
      '=SUM(QUERY("a"))',
      '=MEDIAN(QUERY_GROUP("a", "category"))',
      '=ROUND(QUERY("a"))',
    ]) {
      expect(getValueCall(formula, [])).toBeNull();
    }
  });
});

describe('mapPickedTable', () => {
  const rowFilter = (name: string): TransactionsFilter => ({
    dateRange: null,
    conditions: [{ customName: name, queryFilter: { name } }],
  });
  const query: TransactionsFilter = { dateRange: null, conditions: [] };
  // QUERY_PIVOT: a header row, a label column and two month columns
  const pivotTable = [
    ['', 'Jan', 'Feb'],
    ['Food', 10, 20],
    ['Rent', 30, 40],
    ['Fun', 5, 0],
  ];
  const pivotMap: FormulaSourceMap = {
    query,
    rows: [null, rowFilter('food'), rowFilter('rent'), rowFilter('fun')],
    columns: [null, rowFilter('jan'), rowFilter('feb')],
    isComplete: true,
    hasAllColumns: true,
  };

  it('follows sorted rows', () => {
    const sorted = [pivotTable[0], pivotTable[3], pivotTable[1], pivotTable[2]];
    expect(mapPickedTable(sorted, pivotTable, pivotMap)).toEqual({
      ...pivotMap,
      rows: [null, rowFilter('fun'), rowFilter('food'), rowFilter('rent')],
    });
  });

  it('has not all rows after a filter, or with a row two times', () => {
    const filtered = [pivotTable[0], pivotTable[2]];
    expect(mapPickedTable(filtered, pivotTable, pivotMap)).toEqual({
      ...pivotMap,
      rows: [null, rowFilter('rent')],
      isComplete: false,
    });
    const repeated = [...pivotTable, pivotTable[1]];
    expect(mapPickedTable(repeated, pivotTable, pivotMap)?.isComplete).toBe(
      false,
    );
  });

  it('follows chosen columns', () => {
    const chosen = pivotTable.map(row => [row[2], row[0]]);
    expect(mapPickedTable(chosen, pivotTable, pivotMap)).toEqual({
      ...pivotMap,
      columns: [rowFilter('feb'), null],
      hasAllColumns: false,
    });
    // The label column has no transactions
    const withoutLabels = pivotTable.map(row => [row[1], row[2]]);
    expect(
      mapPickedTable(withoutLabels, pivotTable, pivotMap)?.hasAllColumns,
    ).toBe(true);
  });

  it('gives null when a row or column does not match one source', () => {
    // Changed cells
    expect(
      mapPickedTable(
        pivotTable.map(row =>
          row.map(cell => (typeof cell === 'number' ? cell * 2 : cell)),
        ),
        pivotTable,
        pivotMap,
      ),
    ).toBeNull();
    // Two source columns with the same cells, without the header row
    const sameColumns = [
      ['Food', 1, 1],
      ['Rent', 2, 2],
    ];
    const sameColumnsMap = {
      ...pivotMap,
      rows: [rowFilter('food'), rowFilter('rent')],
    };
    expect(
      mapPickedTable(
        sameColumns.map(row => [row[0], row[1]]),
        sameColumns,
        sameColumnsMap,
      ),
    ).toBeNull();
    // Two source rows with the same cells
    const sameRows = [
      ['Cafe', 5],
      ['Cafe', 5],
    ];
    const sameRowsMap: FormulaSourceMap = {
      query,
      rows: [rowFilter('one'), rowFilter('two')],
      columns: null,
      isComplete: true,
      hasAllColumns: true,
    };
    expect(mapPickedTable([sameRows[0]], sameRows, sameRowsMap)).toBeNull();
  });
});

describe('combineTransactionsFilters', () => {
  it('keeps the days that are in all date ranges', () => {
    expect(
      combineTransactionsFilters(
        {
          dateRange: { start: '2024-01-01', end: '2024-03-31' },
          conditions: [],
        },
        null,
        {
          dateRange: { start: '2024-03-01', end: '2024-04-30' },
          conditions: [],
        },
      ),
    ).toEqual({
      dateRange: { start: '2024-03-01', end: '2024-03-31' },
      conditions: [],
    });
  });
});

describe('toFilterConditions', () => {
  it('adds the date range as two date filters', () => {
    expect(
      toFilterConditions({
        dateRange: { start: '2024-03-01', end: '2024-03-31' },
        conditions: [{ field: 'payee', op: 'is', value: 'shop', type: 'id' }],
      }),
    ).toEqual([
      { field: 'payee', op: 'is', value: 'shop', type: 'id' },
      { field: 'date', op: 'gte', value: '2024-03-01', type: 'date' },
      { field: 'date', op: 'lte', value: '2024-03-31', type: 'date' },
    ]);
  });
});

describe('getQueryTransactionsFilter', () => {
  const shop = {
    field: 'payee',
    op: 'is',
    value: 'shop',
    type: 'id',
  } satisfies RuleConditionEntity;
  const cafe = {
    field: 'payee',
    op: 'is',
    value: 'cafe',
    type: 'id',
  } satisfies RuleConditionEntity;

  it('keeps the conditions of an "and" query', async () => {
    expect(
      await getQueryTransactionsFilter(
        'spending',
        { conditions: [shop, cafe], conditionsOp: 'and' },
        null,
      ),
    ).toEqual({ dateRange: null, conditions: [shop, cafe] });
  });

  it('makes one AQL filter of an "or" query', async () => {
    vi.mocked(send).mockResolvedValue({
      filters: [{ payee: 'shop' }, { payee: 'cafe' }],
    });
    expect(
      await getQueryTransactionsFilter(
        'spending',
        { conditions: [shop, cafe], conditionsOp: 'or' },
        { start: '2024-01-01', end: '2024-01-31', days: 31 },
      ),
    ).toEqual({
      dateRange: { start: '2024-01-01', end: '2024-01-31' },
      conditions: [
        {
          customName: 'Query: spending',
          queryFilter: { $or: [{ payee: 'shop' }, { payee: 'cafe' }] },
        },
      ],
    });
  });

  it('gives null for an AQL query that does not read transactions', async () => {
    expect(
      await getQueryTransactionsFilter(
        'names',
        { aql: { text: '{"table": "payees", "select": ["name"]}' } },
        null,
      ),
    ).toBeNull();
  });
});

describe('getTableClickFilter', () => {
  const isCondition = (
    field: 'account' | 'category',
    value: string,
  ): RuleConditionEntity => ({
    field,
    op: 'is',
    value,
    type: 'id',
  });
  const conditionFilter = (
    field: 'account' | 'category',
    value: string,
  ): TransactionsFilter => ({
    dateRange: null,
    conditions: [isCondition(field, value)],
  });
  const query: TransactionsFilter = {
    dateRange: { start: '2026-01-01', end: '2026-12-31' },
    conditions: [isCondition('account', 'checking')],
  };
  const january: TransactionsFilter = {
    dateRange: { start: '2026-01-01', end: '2026-01-31' },
    conditions: [],
  };

  // QUERY_PIVOT: a header row, a label column, a column for each month
  const wideMap: FormulaSourceMap = {
    query,
    rows: [null, conditionFilter('category', 'food')],
    columns: [null, january],
    isComplete: true,
    hasAllColumns: true,
  };
  // QUERY_GROUP: no header row, a label column and a value column
  const longMap: FormulaSourceMap = {
    query,
    rows: [conditionFilter('category', 'food')],
    columns: null,
    isComplete: true,
    hasAllColumns: true,
  };

  it('gives a value cell its row and column', () => {
    expect(
      getTableClickFilter(wideMap, {
        kind: 'cell',
        rowIndex: 1,
        columnIndex: 1,
      }),
    ).toEqual({
      dateRange: { start: '2026-01-01', end: '2026-01-31' },
      conditions: [
        isCondition('account', 'checking'),
        isCondition('category', 'food'),
      ],
    });
  });

  it('gives a label cell its row', () => {
    const rowFilter = {
      dateRange: query.dateRange,
      conditions: [
        isCondition('account', 'checking'),
        isCondition('category', 'food'),
      ],
    };
    expect(
      getTableClickFilter(wideMap, {
        kind: 'cell',
        rowIndex: 1,
        columnIndex: 0,
      }),
    ).toEqual(rowFilter);
    expect(
      getTableClickFilter(longMap, {
        kind: 'cell',
        rowIndex: 0,
        columnIndex: 0,
      }),
    ).toEqual(rowFilter);
    expect(
      getTableClickFilter(wideMap, { kind: 'row-total', rowIndex: 1 }),
    ).toEqual(rowFilter);
  });

  it('gives a header cell its column, but not the label column', () => {
    expect(
      getTableClickFilter(wideMap, { kind: 'header', columnIndex: 1 }),
    ).toEqual({
      dateRange: { start: '2026-01-01', end: '2026-01-31' },
      conditions: [isCondition('account', 'checking')],
    });
    expect(
      getTableClickFilter(wideMap, { kind: 'header', columnIndex: 0 }),
    ).toBeNull();
    expect(
      getTableClickFilter(wideMap, {
        kind: 'cell',
        rowIndex: 0,
        columnIndex: 0,
      }),
    ).toBeNull();
  });

  it('gives no header filter for a data row that shows as the header', () => {
    expect(
      getTableClickFilter(
        { ...wideMap, rows: [conditionFilter('category', 'food')] },
        { kind: 'header', columnIndex: 1 },
      ),
    ).toBeNull();
    expect(
      getTableClickFilter(longMap, { kind: 'header', columnIndex: 1 }),
    ).toBeNull();
  });

  it('gives a column total its column, and the grand total the query', () => {
    expect(
      getTableClickFilter(wideMap, { kind: 'column-total', columnIndex: 1 }),
    ).toEqual({
      dateRange: { start: '2026-01-01', end: '2026-01-31' },
      conditions: [isCondition('account', 'checking')],
    });
    expect(
      getTableClickFilter(longMap, { kind: 'column-total', columnIndex: 1 }),
    ).toEqual(query);
    expect(getTableClickFilter(wideMap, { kind: 'grand-total' })).toEqual(
      query,
    );
  });

  it('gives no column or grand total when the rows do not have all of the query', () => {
    const limitedMap = { ...longMap, isComplete: false };
    expect(
      getTableClickFilter(limitedMap, { kind: 'column-total', columnIndex: 1 }),
    ).toBeNull();
    expect(getTableClickFilter(limitedMap, { kind: 'grand-total' })).toBeNull();
    // A row still has all of its own transactions
    expect(
      getTableClickFilter(limitedMap, { kind: 'row-total', rowIndex: 0 }),
    ).not.toBeNull();
  });

  it('gives no row or grand total when a row does not have all of its columns', () => {
    const chosenColumnsMap = { ...wideMap, hasAllColumns: false };
    expect(
      getTableClickFilter(chosenColumnsMap, { kind: 'row-total', rowIndex: 1 }),
    ).toBeNull();
    expect(
      getTableClickFilter(chosenColumnsMap, { kind: 'grand-total' }),
    ).toBeNull();
    expect(
      getTableClickFilter(chosenColumnsMap, {
        kind: 'column-total',
        columnIndex: 1,
      }),
    ).not.toBeNull();
  });
});
