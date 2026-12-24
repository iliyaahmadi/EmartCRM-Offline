import { DEAL_NAME, JOB_NAME, PROPERTY_NAME } from './labels';
import type { Needs } from './records';
import { toPersianDigits } from './text';

const BILLION = 1_000_000_000;
const MILLION = 1_000_000;

const unitOf = (toman: number) => (toman >= BILLION ? 2 : toman >= MILLION ? 1 : 0);

function amount(toman: number): string {
  const scaled = [toman, toman / MILLION, toman / BILLION][unitOf(toman)];
  return toPersianDigits(String(Math.round(scaled * 10) / 10).replace('.', '٫'));
}

function money(toman: number): string {
  const unit = unitOf(toman);
  if (unit) return `${amount(toman)} ${unit === 2 ? 'میلیارد' : 'میلیون'}`;
  return `${toPersianDigits(String(toman).replace(/\B(?=(\d{3})+$)/g, '٬'))} تومان`;
}

/** «۱۳ تا ۱۵ میلیارد», «از ۸۰۰ میلیون», «تا ۲ میلیارد»: the unit is said once when both ends share it. */
function range(min?: number | null, max?: number | null): string | null {
  if (min && max != null) return `${unitOf(min) === unitOf(max) ? amount(min) : money(min)} تا ${money(max)}`;
  if (min) return `از ${money(min)}`;
  return max != null ? `تا ${money(max)}` : null;
}

/**
 * «آپارتمان · سعادت‌آباد، شهرک غرب · ۱۳ تا ۱۵ میلیارد», word for word as `NeedsSummary` in EmartCRM-Core writes it: the
 * page must not change when internet goes. Both are tested with `test/samples/needs-summary.json`.
 */
export function needsSummary(n: Needs | undefined): string | null {
  if (!n) return null;
  const types = (n.propertyTypes ?? []).slice(0, 2).map((t) => PROPERTY_NAME[t] ?? t);
  const areas = n.areas ?? [];
  const budget = range(n.budgetMin, n.budgetMax);
  const rent = n.dealType === 'rent';
  return [
    n.builder ? n.builder.jobs.map((j) => JOB_NAME[j] ?? j).join('/') : types.join('/') || DEAL_NAME[n.dealType],
    areas.length > 2 ? `${areas[0]}، ${areas[1]} و …` : areas.join('، '),
    budget && (rent ? `ودیعه ${budget}` : n.builder ? `سرمایه ${budget}` : budget),
    rent && n.monthlyRentMax != null ? `اجاره تا ${money(n.monthlyRentMax)}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
}
