import { send } from '@actual-app/core/platform/client/connection';
import type { RuleConditionEntity } from '@actual-app/core/types/models';
import { describe, expect, it, vi } from 'vitest';

import {
  combineTransactionsFilters,
  getQueryTransactionsFilter,
  getSourceFunctionName,
  getTableClickFilter,
  toFilterConditions,
} from './formulaSourceMap';
import type { FormulaSourceMap, TransactionsFilter } from './formulaSourceMap';

vi.mock('@actual-app/core/platform/client/connection', () => ({
  send: vi.fn(),
}));

describe('getSourceFunctionName', () => {
  it('gives the function of a formula that is one call', () => {
    expect(getSourceFunctionName('=QUERY_GROUP("a", "category")', [])).toBe(
      'QUERY_GROUP',
    );
    expect(getSourceFunctionName(' = query_table("a", TRUE())', [])).toBe(
      'QUERY_TABLE',
    );
    // Brackets and quotes in the text of an argument
    expect(getSourceFunctionName('=QUERY_GROUP("a ("" b", "payee")', [])).toBe(
      'QUERY_GROUP',
    );
  });

  it('gives null for a formula that does more than one call', () => {
    for (const formula of [
      '=SORT(QUERY_GROUP("a", "category"))',
      '=QUERY_GROUP("a", "category") & "x"',
      '=QUERY("a")',
      '=QUERY_GROUP("a", "category"',
    ]) {
      expect(getSourceFunctionName(formula, [])).toBeNull();
    }
  });

  it('follows a named formula that is all of the formula', () => {
    const namedFormulas = [
      {
        name: 'Spending',
        formula: '=QUERY_PIVOT("a", "category", , "month")',
        uses: [],
      },
      { name: 'Sorted', formula: '=SORT(Spending)', uses: ['Spending'] },
    ];
    expect(getSourceFunctionName('=spending', namedFormulas)).toBe(
      'QUERY_PIVOT',
    );
    expect(getSourceFunctionName('=Sorted', namedFormulas)).toBeNull();
    expect(getSourceFunctionName('=Unknown', namedFormulas)).toBeNull();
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
  };
  // QUERY_GROUP: no header row, a label column and a value column
  const longMap: FormulaSourceMap = {
    query,
    rows: [conditionFilter('category', 'food')],
    columns: null,
    isComplete: true,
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
});
