import type { BuilderJob, DealStage, DealType, PropertyType } from './records';

/** Names as the server writes them (`Catalog` in EmartCRM-Core). */
export const STAGE_NAME: Record<DealStage, string> = {
  first_contact: 'تماس اول',
  visit: 'بازدید',
  negotiation: 'مذاکره',
  agreement: 'توافق',
  closed: 'بسته شد',
  lost: 'از دست رفت',
};

export const OPEN_STAGES: DealStage[] = ['first_contact', 'visit', 'negotiation', 'agreement'];

export const DEAL_NAME: Record<DealType, string> = { sale: 'فروش', rent: 'رهن و اجاره', presale: 'پیش‌فروش', partnership: 'مشارکت' };

export const JOB_NAME: Record<BuilderJob, string> = {
  buy_land: 'خرید کلنگی یا زمین',
  partner_to_build: 'مشارکت در ساخت',
  partner_to_renovate: 'مشارکت در بازسازی',
  buy_to_renovate: 'خرید برای بازسازی',
};

export const PROPERTY_NAME: Record<PropertyType, string> = {
  apartment: 'آپارتمان',
  villa: 'ویلا',
  house: 'خانه ویلایی',
  teardown: 'کلنگی',
  land: 'زمین',
  office: 'اداری',
  shop: 'تجاری',
  other: 'سایر',
};
