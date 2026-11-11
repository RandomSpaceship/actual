import { theme } from '@actual-app/components/theme';
import { View } from '@actual-app/components/view';
import type { FormulaTableColumnType } from '@actual-app/core/types/models';
import { css } from '@emotion/css';

import { useFormulaValueFormatter } from '#components/formula/formatFormulaValue';
import { PrivacyFilter } from '#components/PrivacyFilter';

import { ReportCardValueSkeleton } from './ReportCardValueSkeleton';

const FONT_SIZE_SCALE_FACTOR = 1.6;
const CONTAINER_MARGIN = 8;

type FormulaResultProps = {
  value: number | string | null;
  loading?: boolean;
  error?: string | null;
  fontSizeMode?: 'dynamic' | 'static';
  staticFontSize?: number;
  customColor?: string | null;
  valueFormat?: 'auto' | FormulaTableColumnType;
  // A click on the value opens its transactions
  onOpenTransactions?: () => void;
};

const clickableValueClassName = css({
  cursor: 'pointer',
  ':hover': { textDecoration: 'underline' },
});

export function FormulaResult({
  value,
  loading = true,
  error = null,
  fontSizeMode = 'dynamic',
  staticFontSize = 32,
  customColor = null,
  valueFormat = 'auto',
  onOpenTransactions,
}: FormulaResultProps) {
  const formatFormulaValue = useFormulaValueFormatter();

  // 'auto' shows a number as money, and text as the formula gives it
  const displayValue = error
    ? error
    : formatFormulaValue(
        value ?? null,
        valueFormat === 'auto'
          ? typeof value === 'number'
            ? 'money'
            : 'text'
          : valueFormat,
      );

  const lines = displayValue.split(/\r?\n/);
  const lineCount = lines.length;
  const longestLineLength = Math.max(...lines.map(line => line.length), 1);
  const fontSize =
    fontSizeMode === 'static'
      ? `${staticFontSize}px`
      : `min(${(FONT_SIZE_SCALE_FACTOR * 100) / longestLineLength}cqi, calc((100cqb - ${CONTAINER_MARGIN * 2}px) / ${lineCount}))`;

  // Determine color
  const color = customColor
    ? customColor
    : error
      ? theme.errorText
      : theme.pageText;

  return (
    <View style={{ flex: 1, width: '100%', containerType: 'size' }}>
      {loading && <ReportCardValueSkeleton />}
      {!loading && (
        <View
          aria-label={displayValue}
          style={{
            alignItems: 'center',
            flexGrow: 1,
            flexShrink: 1,
            width: '100%',
            height: '100%',
            maxWidth: '100%',
            fontSize,
            lineHeight: 1,
            margin: `${CONTAINER_MARGIN}px 0`,
            justifyContent: 'center',
            color,
          }}
        >
          <span
            aria-hidden="true"
            className={
              onOpenTransactions && !error ? clickableValueClassName : undefined
            }
            onClick={error ? undefined : onOpenTransactions}
            style={{
              whiteSpace: 'pre-wrap',
              textAlign: 'center',
              wordBreak: 'break-word',
            }}
          >
            <PrivacyFilter>{displayValue}</PrivacyFilter>
          </span>
        </View>
      )}
    </View>
  );
}
