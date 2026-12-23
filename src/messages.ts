/**
 * What the local copy says when it answers in place of the server. The apps' own forms use these too
 * (`src/lib/messages.ts` in each app), so a wording is changed here only.
 */
export const messages = {
  validation: { phone: 'شماره تماس معتبر نیست' },
  subscription: { ended: 'اشتراک دفتر به پایان رسیده است. اطلاعات شما محفوظ است. برای ثبت و ویرایش، اشتراک را تمدید کنید.' },
  offline: {
    expired: 'مهلت استفاده بدون اینترنت به پایان رسیده است. برای ادامه ثبت و ویرایش، به اینترنت متصل شوید.',
    notFound: 'پیدا نشد',
    clientNotFound: 'مشتری پیدا نشد',
    listingNotFound: 'فایل پیدا نشد',
    changeRefused: 'این تغییر در سرور ثبت نشد.',
  },
  clients: {
    name: 'نام مشتری را وارد کنید',
    type: 'نوع مشتری را انتخاب کنید',
    note: 'متن یادداشت را وارد کنید',
    duplicatePhone: 'مشتری با این شماره قبلاً ثبت شده است',
    needsMissing: 'نیاز ثبت نشده',
  },
  followUps: {
    title: 'عنوان پیگیری را وارد کنید',
    dueAt: 'زمان پیگیری را انتخاب کنید',
  },
  deals: {
    title: 'عنوان معامله را وارد کنید',
    type: 'نوع معامله را انتخاب کنید',
    badStage: 'مرحله نامعتبر است',
    lostReason: 'دلیل از دست رفتن را وارد کنید',
  },
  listings: {
    area: 'محله را انتخاب کنید',
    size: 'متراژ را وارد کنید',
    colleague: 'دفتر همکار را انتخاب کنید',
    badStatus: 'وضعیت نامعتبر است',
    readOnly: 'شما دسترسی ویرایش این فایل را ندارید',
  },
} as const;
