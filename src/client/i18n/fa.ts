import type { Dict } from './en.js';

/**
 * Persian.
 *
 * `const fa: Dict` is the whole enforcement: `Dict` is `Record<keyof typeof en, string>`, so
 * a missing key or a typo is a **compile error** rather than a fallback nobody notices in a
 * language they do not read. `tests/unit/i18n.test.ts` covers what the type cannot — that no
 * value is empty, and that no value that has to be translated is still the English one.
 *
 * **Numbers and identifiers stay in Latin digits in both languages** and that is deliberate
 * rather than lazy: `Intl.NumberFormat('fa-IR')` yields `۸۰۸۰` for a port, `۹۴۰` for a byte
 * count, and a commit id that is not the commit id. The operator reads these to compare them
 * with a terminal and to paste them, so Persian digits would make them worse than
 * unlocalised. The Jalali *calendar* is kept, because a date is read rather than pasted.
 * See `lib/format.ts`.
 */
const fa: Dict = {
  // ── Chrome ───────────────────────────────────────────────────────────────
  'app.name': 'پنل کنترل',
  'app.signOut': 'خروج',
  'app.signedInAs': 'وارد شده با {username}',
  'app.buildId': 'ساخت {id}',
  'nav.projects': 'پروژه‌ها',
  'nav.overview': 'نمای کلی',
  'nav.sessions': 'نشست‌ها',
  'nav.security': 'امنیت',
  'nav.secrets': 'کلیدها',
  'nav.audit': 'گزارش رویدادها',
  'nav.skipToContent': 'پرش به محتوا',

  // ── Generic ──────────────────────────────────────────────────────────────
  'common.cancel': 'لغو',
  'common.confirm': 'تأیید',
  'common.close': 'بستن',
  'common.copy': 'کپی',
  'common.copied': 'کپی شد',
  'common.loading': 'در حال بارگذاری…',
  'common.retry': 'تلاش دوباره',
  'common.refresh': 'به‌روزرسانی',
  'common.none': 'هیچ',
  'common.never': 'هرگز',
  'common.unknown': 'نامعلوم',
  'common.yes': 'بله',
  'common.no': 'خیر',
  'common.set': 'تنظیم‌شده',
  'common.notSet': 'تنظیم نشده',
  'common.characters': '{count} نویسه',
  'common.language': 'زبان',
  'table.expand': 'نمایش جزئیات',
  'table.collapse': 'پنهان‌کردن جزئیات',
  'table.more': '{count} مورد دیگر',
  'time.exact': 'دقیقاً {local} — {utc} به وقت UTC',
  'common.english': 'English',
  'common.persian': 'فارسی',

  // ── Login ────────────────────────────────────────────────────────────────
  'login.title': 'ورود',
  'login.username': 'نام کاربری',
  'login.password': 'گذرواژه',
  'login.submit': 'ادامه',
  'login.working': 'در حال بررسی…',
  'login.slowWarning':
    'این کار می‌تواند تا سی ثانیه طول بکشد. تأخیر با هر تلاش ناموفق بیشتر می‌شود و عمدی است — همین چیزی است که جای قفل‌کردن حساب را گرفته.',
  'login.inProgress': 'یک تلاش در جریان است. هر بار فقط یکی اجرا می‌شود؛ تا پایانش صبر کنید.',
  'login.failed': 'این اطلاعات پذیرفته نشد.',
  'login.rateLimited': 'درخواست‌ها بیش از حد است. {seconds} ثانیه دیگر تلاش کنید.',

  'totp.title': 'عامل دوم',
  'totp.explain':
    'کد شش‌رقمی برنامهٔ احرازهویت را وارد کنید. کد بازیابی هم در همین فیلد وارد می‌شود.',
  'totp.code': 'کد',
  'totp.submit': 'بررسی',
  'totp.failed': 'این کد پذیرفته نشد.',
  'totp.expiresIn': 'این مرحله در {time} منقضی می‌شود.',
  'totp.expired': 'پنجرهٔ ورود پس از پنج دقیقه بسته شد. از صفحهٔ گذرواژه دوباره شروع کنید.',
  'totp.usedRecoveryCode': 'از یک کد بازیابی استفاده شد. {count} کد باقی مانده است.',

  'enroll.title': 'راه‌اندازی احرازهویت دوعاملی',
  'enroll.explain':
    'احرازهویت دوعاملی الزامی است. این کلید را به برنامهٔ احرازهویت اضافه کنید و کدی که نشان می‌دهد را وارد کنید.',
  'enroll.secret': 'کلید',
  'enroll.uri': 'یا این نشانی را در برنامهٔ احرازهویت باز کنید',
  'enroll.noQr':
    'پنل کد QR نمی‌سازد: تصویر باید از خود کلید ساخته شود، و دوربین کاری می‌کند که تایپ‌کردن هم می‌کند.',
  'enroll.verify': 'تأیید کد',

  'recovery.title': 'کدهای بازیابی',
  'recovery.explain':
    'هر کد یک‌بار و به‌جای کد برنامهٔ احرازهویت کار می‌کند. این تنها بار نمایش آن‌هاست — پنل فقط درهم‌سازی‌شان را نگه می‌دارد و نمی‌تواند دوباره نشانشان دهد.',
  'recovery.acknowledge': 'این کدها را ذخیره کردم',
  'recovery.remaining': '{count} کد بازیابی استفاده‌نشده',
  'recovery.done': 'ادامه',

  // ── Step-up ──────────────────────────────────────────────────────────────
  'stepup.title': 'تأیید هویت',
  'stepup.explain':
    'این کار به گذرواژه و یک کد تازه نیاز دارد. تأییدیه پنج دقیقه و فقط روی همین نشست معتبر است.',
  'stepup.submit': 'تأیید',
  'stepup.active': 'تأیید‌شده تا {time}',
  'stepup.failed': 'این گذرواژه یا کد پذیرفته نشد.',

  // ── Sessions ─────────────────────────────────────────────────────────────
  'sessions.title': 'نشست‌ها',
  'sessions.explain':
    'هر نشستی که می‌تواند به این پنل برسد. لغو یک نشست در همان درخواست بعدی‌اش اثر می‌گذارد — نشست‌ها روی سرور نگه داشته می‌شوند دقیقاً برای همین که لغو، فاصله‌ای نداشته باشد.',
  'sessions.current': 'همین دستگاه',
  'sessions.created': 'شروع',
  'sessions.lastSeen': 'آخرین فعالیت',
  'sessions.expires': 'انقضای بی‌کاری',
  'sessions.absolute': 'انقضای قطعی',
  'sessions.level': 'سطح',
  'sessions.levelPre': 'فقط گذرواژه',
  'sessions.levelFull': 'هر دو عامل',
  'sessions.userAgent': 'کلاینت',
  'sessions.clientSummary': '{browser} روی {platform}',
  'sessions.clientRaw': 'رشتهٔ کلاینت، دقیقاً همان‌طور که دریافت شد',
  'sessions.revoke': 'لغو',
  'sessions.revokeOthers': 'لغو همهٔ نشست‌های دیگر',
  'sessions.revoked': '{count} نشست لغو شد',
  'sessions.noIpNote':
    'ستون نشانی وجود ندارد و عمدی است: هیچ‌چیز در این پنل بر اساس نشانی کلاینت تصمیم نمی‌گیرد، پس به‌عنوان چیزی که باید به آن واکنش داد نگه داشته نمی‌شود.',

  // ── Security ─────────────────────────────────────────────────────────────
  'security.title': 'امنیت',
  'security.password.title': 'تغییر گذرواژه',
  'security.password.new': 'گذرواژهٔ جدید',
  'security.password.repeat': 'تکرار گذرواژه',
  'security.password.mismatch': 'دو مقدار یکسان نیستند.',
  'security.password.consequence':
    'همهٔ نشست‌های دیگر بی‌درنگ لغو می‌شوند. تنها دلیل تغییر گذرواژه این است که ممکن است لو رفته باشد، و تغییر روی یک دستگاه، کسی را که نگرانش هستید وارد نگه می‌داشت.',
  'security.password.submit': 'تغییر گذرواژه',
  'security.password.done': 'گذرواژه تغییر کرد. {count} نشست دیگر لغو شد.',

  'security.recovery.title': 'ساخت دوبارهٔ کدهای بازیابی',
  'security.recovery.consequence':
    'ده کد فعلی بی‌درنگ از کار می‌افتند. ده کد تازه یک‌بار نشان داده می‌شوند و هرگز دوباره.',
  'security.recovery.submit': 'ساخت دوباره',

  'security.2fa.title': 'خاموش‌کردن احرازهویت دوعاملی',
  'security.2fa.consequence':
    'گذرواژه تنها چیزی می‌شود که میان این پنل و هر کسی که نشانی‌اش را پیدا کرده باقی می‌ماند. کدهای بازیابی هم با آن از بین می‌روند. هیچ دلیلی برای این کار نیست جز رفتن به برنامهٔ احرازهویت تازه، و ثبت‌نام دوباره همان کار را بدون خاموش‌کردن انجام می‌دهد.',
  'security.2fa.submit': 'خاموش‌کردن دوعاملی',
  'security.2fa.done': 'احرازهویت دوعاملی خاموش است. از صفحهٔ ورود دوباره ثبت‌نام کنید.',

  'security.basePath.title': 'ساخت دوبارهٔ نشانی محرمانه',
  'security.basePath.consequence':
    'نشانی‌ای که الان استفاده می‌کنید از کار می‌افتد. پنل باید دوباره راه‌اندازی شود تا نشانی تازه اثر کند، و تا وقتی نشانی جدید را باز نکنید راهی برای برگشتن نیست — پنل نمی‌تواند از صفحه‌ای که دیگر ارائه نمی‌دهد آن را دوباره نشان دهد.',
  'security.basePath.submit': 'ساخت دوبارهٔ نشانی',
  'security.basePath.typeToConfirm': 'برای تأیید {word} را تایپ کنید',
  'security.basePath.newValue': 'نشانی تازه',
  'security.basePath.saveIt':
    'همین حالا و پیش از راه‌اندازی دوباره ذخیره کنید. در config/instance.json روی حجم هم نوشته شده است.',
  'security.basePath.restart': 'پنل را دوباره راه‌اندازی کنید و بعد نشانی تازه را باز کنید.',
  'security.basePath.envPinned':
    'PANEL_BASE_PATH در محیط تنظیم شده و در هر راه‌اندازی برنده است. آن را همان‌جا تغییر دهید.',

  // ── Secrets ──────────────────────────────────────────────────────────────
  'secrets.title': 'کلیدها',
  'secrets.explain':
    'رمزنگاری‌شده ذخیره می‌شوند و به‌صورت تنظیم‌شده یا تنظیم‌نشده با یک طول نشان داده می‌شوند. هرگز مقدار ماسک‌شده: چهار نویسهٔ آخر یک شناسهٔ نه‌رقمی بیشترِ آن است.',
  'secrets.scope': 'دامنه',
  'secrets.name': 'نام',
  'secrets.updated': 'به‌روزرسانی',
  'secrets.reveal': 'نمایش',
  'secrets.hide': 'پنهان‌کردن',
  'secrets.revealed': '{seconds} ثانیه دیگر دوباره پنهان می‌شود.',
  'secrets.revealWarning':
    'نمایش یک سطر در گزارش رویدادها می‌نویسد. مقدار با پنهان‌شدن از صفحه بیرون می‌رود.',
  'secrets.clipboardWarning':
    'کلیپ‌بورد بیشتر از این صفحه عمر می‌کند و هر چیزی که بتواند بچسباند می‌تواند بخواندش.',
  'secrets.set': 'تنظیم مقدار',
  'secrets.value': 'مقدار',
  'secrets.save': 'ذخیره',
  'secrets.saved': 'ذخیره شد.',
  'secrets.empty': 'هنوز هیچ کلیدی ذخیره نشده است.',

  // ── Projects ─────────────────────────────────────────────────────────────
  'projects.title': 'پروژه‌ها',
  'projects.explain':
    'هر پروژه فضای کاری‌ای است با هویت و احرازگذارهای خودش. نام، برچسب است: شناسه‌ای که زیرش می‌نشیند هرگز تغییر نمی‌کند، پس تغییر نام نه پوشه‌ای را جابه‌جا می‌کند و نه چیزی را از کار می‌اندازد.',
  'projects.caption': 'پروژه‌ها با شناسه‌ها، تاریخ‌ها و وضعیت تنظیماتشان',
  'projects.empty': 'هنوز پروژه‌ای نیست. اولین پروژه را بسازید.',
  'projects.colSlug': 'نام',
  'projects.colUuid': 'شناسه',
  'projects.colCreated': 'ایجاد شده',
  'projects.colSettings': 'تنظیمات',
  'projects.isolated': 'ایزوله',
  'projects.shared': 'مشترک',
  'projects.slugLabel': 'نام',
  'projects.slugHint': 'دو تا چهل حرف، رقم یا خط تیره. این برچسب است، نه نشانی.',
  'projects.isolatedLabel': 'تنظیمات این پروژه جدا نگه داشته شود',
  'projects.isolatedHint': 'ایزوله یعنی پروژه تنظیمات خودش را دارد، نه پیش‌فرض مشترک.',
  'projects.create': 'ایجاد پروژه',
  'projects.open': 'باز کردن',
  'projects.rename': 'تغییر نام',
  'projects.save': 'ذخیره',
  'projects.delete': 'حذف',
  'projects.deleteTitle': '{slug} حذف شود؟',
  'projects.deleteWarn':
    'این کار پوشهٔ پروژه را روی حجم نابود می‌کند: فضای کاری‌اش، خانهٔ کلودش و هر احرازگذاری را که برایش ذخیره شده است. بازگشت‌پذیر نیست.',
  'projects.deleteConfirm': 'حذف قطعی',
  'projects.created': '{slug} ساخته شد.',
  'projects.createdAdjusted': 'نام {requested} گرفته شده بود، پس پروژه با نام {slug} ساخته شد.',
  'projects.slugSaved': 'نام به {slug} تغییر کرد.',
  'projects.slugAdjusted': 'نام {requested} گرفته شده بود، پس پروژه اکنون {slug} نام دارد.',
  'projects.settingsSaved': 'ذخیره شد.',
  'projects.deleted': '{slug} حذف شد.',

  // ── One project ──────────────────────────────────────────────────────────
  'project.notFound': 'هیچ پروژه‌ای با این شناسه نیست.',
  'project.tabs': 'بخش‌های پروژه',
  'project.tabSummary': 'خلاصه',
  'project.tabFiles': 'پرونده‌ها',
  'project.tabPortability': 'قابل حمل بودن',
  'project.tabTelegram': 'تلگرام — {milestone}',
  'project.tabSettings': 'تنظیمات و احرازگذارها — {milestone}',
  'project.tabImport': 'درون‌ریزی — {milestone}',
  'project.tabTerminal': 'پایانه — {milestone}',
  'project.tabSoon': 'هنوز ساخته نشده است. این تب، در همان نسخه اضافه‌اش می‌کند.',
  'project.summary': 'خلاصهٔ پروژه',
  'project.fieldUpdated': 'آخرین تغییر',
  'project.slugIsLabel':
    'نام، برچسب است. این شناسه، نشانی پروژه است و با تغییر نام دست نمی‌خورد.',

  // ── The file browser (M2.3) ─────────────────────────────────────────────
  'files.caption': 'پرونده‌ها با نوع، اندازه و زمان تغییر',
  'files.colName': 'نام',
  'files.colKind': 'نوع',
  'files.colSize': 'اندازه',
  'files.colModified': 'تغییر',
  'files.kindDir': 'پوشه',
  'files.kindFile': 'پرونده',
  'files.kindLink': 'پیوند',
  'files.kindOther': 'دیگر',
  'files.empty': 'این پوشه خالی است.',
  'files.root': 'فضای کاری',
  'files.up': 'یک پوشه بالاتر',
  'files.loadMore': 'مورد بیشتر',
  'files.refresh': 'به‌روزرسانی',
  'files.newFolder': 'پوشهٔ تازه',
  'files.newFolderTitle': 'پوشهٔ تازه',
  'files.newFile': 'پروندهٔ تازه',
  'files.newFileTitle': 'پروندهٔ تازه',
  'files.nameField': 'نام',
  'files.create': 'ساختن',
  'files.upload': 'بارگذاری پرونده‌ها',
  'files.uploadHint':
    'پرونده‌ها به‌صورت قطعه‌های پیوسته، دو مورد هم‌زمان، در همان پوشه‌ای که می‌بینید بارگذاری می‌شوند. هر سطر پیشرفت همان پرونده را نشان می‌دهد، و همان نامی که مرورگر می‌دهد، نام ذخیره است.',
  'files.statusWaiting': 'در انتظار',
  'files.statusUploading': 'در حال بارگذاری',
  'files.statusDone': 'انجام شد',
  'files.statusFailed': 'ناموفق',
  'files.uploadList': 'بارگذاری‌های همین دسته',
  'files.uploadProgress': 'پیشرفت بارگذاری',
  'files.uploadBytes': '{sent} از {total}',
  'files.uploadRetry': 'این پرونده دوباره آزموده شود',
  'files.phasePreparing': 'آماده‌سازی',
  'files.phaseWaiting': 'در انتظار پاسخ سرور',
  'files.phaseRetrying': 'تلاش دوباره',
  'files.phaseStalled': 'ایستاده — داده‌ای جابه‌جا نمی‌شود',
  'files.phaseFinalizing': 'پایان‌بندی',
  'files.uploadStalled':
    'ارسال داده متوقف شد. با تلاش دوبارهٔ همین پرونده، از آخرین نقطه‌ای که سرور تأیید کرده ادامه می‌یابد، نه از ابتدا.',
  'files.uploadNoReply':
    'سرور به‌موقع پاسخ نداد و نگفت پرونده تا کجا رسیده است. اینکه آخرین بایت‌هایش ذخیره شده یا نه قطعی نیست؛ پیش از تلاش دوباره، پوشه را ببینید.',
  'files.uploadRecoveryUnknown':
    'پنل نمی‌تواند اثبات کند این پرونده ذخیره شده است یا نه. پیش از تلاش دوباره، پوشه را ببینید.',
  'files.uploadRedirected':
    'سرور از نشانی‌ای غیرمنتظره پاسخ داد؛ پاسخ پذیرفته نشد. اینکه هیچ‌یک از این بایت‌ها نوشته شده یا نه قطعی نیست؛ پیش از تلاش دوباره، پوشه را ببینید.',
  'files.uploadInconsistent':
    'سرور پیشرفتی گزارش کرد که این بارگذاری نفرستاده بود؛ برای نوشتن بایت‌های نادرست همان‌جا متوقف شد.',
  'files.uploadBadResponse':
    'سرور پاسخی داد که این پنل نمی‌تواند بخواند؛ پاسخ پذیرفته نشد.',
  'files.uploadRefused': 'سرور این بارگذاری را نپذیرفت و هیچ دادهٔ دیگری فرستاده نشد.',
  'files.download': 'دریافت',
  'files.rename': 'تغییر نام',
  'files.renameTitle': 'نام {name} تغییر کند',
  'files.delete': 'حذف',
  'files.deleteTitle': '{name} حذف شود؟',
  'files.deleteWarn':
    'این ورودی از فضای کاری حذف می‌شود. پوشه فقط تا وقتی خالی است حذف می‌شود، و هیچ‌یک از این کارها بازگشت‌پذیر نیست.',
  'files.deleted': '{name} حذف شد.',
  'files.created': '{name} ساخته شد.',
  'files.renamed': 'نام به {name} تغییر کرد.',
  'files.uploaded': '{count} مورد بارگذاری شد',
  'files.symlinkNote':
    'یک پیوند نمادین که فقط برای دیده‌شدن در فهرست مانده است. پنل هرگز آن را باز یا دنبال نمی‌کند، تغییر نامش نمی‌دهد و حذفش نمی‌کند؛ آن را از Claude یا از پایانه حذف کنید.',
  'files.save': 'ذخیره',
  'files.saved': '{name} ذخیره شد.',
  'files.unsaved': 'تغییرات ذخیره‌نشده',
  'files.reload': 'خواندن دوباره از دیسک',
  'files.conflict':
    'این پرونده پس از باز شدن روی دیسک تغییر کرده و چیزی نوشته نشده است. هر دو نسخه کنار هم در پایین است: آن‌ها را بخوانید و انتخاب کنید پرونده کدام را نگه دارد.',
  'files.conflictMine': 'نسخهٔ شما (ذخیره‌نشده)',
  'files.conflictDisk': 'نسخهٔ فعلی روی دیسک',
  'files.conflictUseDisk': 'استفاده از نسخهٔ دیسک',
  'files.conflictOverwrite': 'ذخیرهٔ نسخهٔ من روی نسخهٔ دیسک',
  'files.conflictBack': 'بازگشت به ویرایش',
  'files.conflictGone':
    'این پرونده هنگام ویرایش شما روی دیسک حذف شده است؛ متن شما هنوز در ویرایشگر است.',
  'files.conflictUnreadable':
    'نسخهٔ روی دیسک دیگر در ویرایشگر نمایش داده نمی‌شود، پس چیزی برای مقایسه نیست: دودویی است، بزرگ‌تر از حد ویرایشگر است، یا خوانده نشد. برای دیدن آنچه جایگزین می‌شود، دریافت کنید.',
  'files.leaveTitle': 'با ذخیره‌نشدن خارج شوید؟',
  'files.leaveWarn': 'ویرایشگر تغییرات ذخیره‌نشده دارد. خارج‌شدن آن‌ها را رها می‌کند.',
  'files.leaveConfirm': 'رها کردن و ادامه',
  'files.editorLabel': 'پروندهٔ باز در ویرایشگر',
  'files.listLabel': 'پوشهٔ در حال مرور',

  // ── File errors, keyed by the server's closed codes ──────────────────────
  'error.invalidPath':
    'این نام یا مسیر مجاز نیست: جداکننده، نویسه‌های کنترلی، فاصلهٔ ابتدا یا انتها، و نقطهٔ انتهایی پذیرفته نمی‌شود.',
  'error.invalidText': 'این متن قابل خواندن به‌عنوان متن نبود.',
  'error.symlinkRefused': 'در مسیر یک پیوند نمادین هست. پنل از فضای کاری بیرون نمی‌رود.',
  'error.pathRefused':
    'این مسیر به بیرون از فضای کاری می‌رسد، یا نام دیگری برای پرونده‌ای است که در جای دیگری از دیسک هم هست؛ پنل چنین پرونده‌ای را ارائه نمی‌دهد.',
  'error.notAFile': 'این یک پرونده نیست.',
  'error.notADirectory': 'این یک پوشه نیست.',
  'error.exists': 'چیزی با همین نام از قبل هست.',
  'error.notEmpty': 'این پوشه خالی نیست. پوشه‌ای که هنوز محتوا دارد حذف نمی‌شود.',
  'error.unsupportedKind': 'این ورودی پروندهٔ معمولی نیست، پس نمی‌توان ویرایشش کرد یا رویش نوشت.',
  'error.binary': 'این پرونده بایت‌هایی غیر از متن دارد. می‌توان دریافتش کرد، نه ویرایشش.',
  'error.tooLargeForEditor': 'این پرونده از حد ویرایشگر بزرگ‌تر است. می‌توان دریافتش کرد، نه بازش کرد.',
  'error.preconditionRequired': 'این ذخیره نسخه‌ای از پرونده همراه نداشت. دوباره بخوانید و تلاش کنید.',
  'error.staleVersion': 'این پرونده پس از بازشدن تغییر کرده، پس چیزی نوشته نشد.',
  'error.ioFailed': 'فضای ذخیره‌سازی این عمل را نپذیرفت. حجم ممکن است پر یا فقط‌خواندنی باشد.',

  // ── Export records — the metadata list (M2.4) ────────────────────────────
  // The Persian half of the metadata list. Same contract as the English: these rows
  // are bookkeeping records in the panel’s list table, never a backup.
  'exports.title': 'رکوردهای خروجی (فقط فراداده)',
  'exports.unavailable': 'ساخت پشتیبان قابل انتقال، بارگیری و وارد کردن آن هنوز در دسترس نیست.',
  'exports.explain':
    'این سطرها فراداده‌ای هستند که به‌دلیل فهرست کردن خروجی‌ها در پنل ضبط شده‌اند. یک رکورد بایگانی است: به معنای وجود پروندهٔ پشتیبان نیست و پشتیبانی تأییدنشده هم نیست. ساخت پشتیبان قابل انتقال، بارگیری، وارد کردن و بازیابی آن هنوز در دسترس نیست.',
  'exports.scope': 'رکوردها برای کل این نصب نگه داشته می‌شوند — همهٔ پروژه‌ها، نه فقط این پروژه.',
  'exports.liveView': 'نمای زندهٔ فراداده — برای خواندن تازه‌ترین رکوردها از سرور، فهرست را نوسازی کنید.',
  'exports.empty': 'هنوز هیچ رکورد خروجی‌ای ضبط نشده است.',
  'exports.end': 'همهٔ رکوردهای خروجیِ ضبط‌شده در فهرست هستند.',
  'exports.loadMore': 'بارگیری موارد بیشتر',
  'exports.refresh': 'نوسازی',
  'exports.retry': 'تلاش دوباره',
  'exports.colWhen': 'زمان ضبط',
  'exports.colRecord': 'رکورد',
  'exports.colSize': 'حجم',
  'exports.colState': 'وضعیت',
  'exports.colFingerprint': 'اثر انگشت',
  'exports.stateRecorded': 'ضبط‌شده (فراداده)',
  'exports.sizeNotRecorded': 'ضبط نشده',
  'exports.fingerprintSummary':
    'فرادادهٔ اثر انگشت ضبط‌شده، اگر موجود باشد. وجود آن به معنای تأیید پشتیبان یا موجود بودن پرونده نیست. مقدار کامل در جزئیات همان سطر است.',
  'exports.fingerprintFull': 'مقدار کامل فراداده',
  'exports.fingerprintNone': 'ثبت نشده',
  'exports.errorLoad': 'بارگیری رکوردهای خروجی ممکن نشد.',
  'exports.errorMore': 'بارگیری صفحهٔ بعدی رکوردهای خروجی ممکن نشد.',
  'exports.errorContract': 'سرور صفحه‌ای ناسازگار فرستاد — نشانگر بارگیری موارد بیشتر وجود ندارد — و نمی‌توان به این فهرست اعتماد کرد. تلاش دوباره کنید و اگر تکرار شد گزارش دهید.',
  'exports.a11yRecords': 'رکوردهای خروجی (فقط فراداده) — نمای زندهٔ سرور، نه پشتیبان',

  // ── The command palette ──────────────────────────────────────────────────
  'palette.title': 'فهرست فرمان‌ها',
  'palette.placeholder': 'برای یافتن فرمان یا پروژه بنویسید',
  'palette.hint': 'کلیدهای جهت حرکت می‌کنند، Enter اجرا می‌کند، Escape می‌بندد.',
  'palette.noMatch': 'چیزی یافت نشد.',
  'palette.openProject': 'باز کردن {slug}',
  'palette.createProject': 'ایجاد پروژه',
  'palette.goToAudit': 'رفتن به گزارش رویدادها',
  'palette.switchLocale': 'تغییر زبان به {language}',

  'telegram.title': 'اعلان‌های تلگرام',
  'telegram.configured': 'تنظیم‌شده',
  'telegram.notConfigured': 'تنظیم نشده',
  'telegram.botToken': 'توکن بات',
  'telegram.chatId': 'شناسهٔ گفت‌وگو',
  'telegram.queue': 'صف',
  'telegram.queueCounts':
    '{pending} در انتظار، {sending} در حال ارسال، {sent} ارسال‌شده، {abandoned} رهاشده',
  'telegram.lastSuccess': 'آخرین تحویل',
  'telegram.lastFailure': 'آخرین خطا',
  'telegram.dropped': '{count} رویداد رد شد چون صف پر بود',
  'telegram.test': 'ارسال پیام آزمایشی',
  'telegram.testQueued': 'با شناسهٔ {id} در صف قرار گرفت. تحویل هرگز همزمان نیست.',
  'telegram.healthy': 'در حال تحویل',
  'telegram.stale': '{age} است که چیزی تحویل نشده',
  'telegram.neverDelivered': 'هرگز چیزی تحویل نشده است',
  'telegram.moreInM25': 'تنظیم بات کار M2.5 است. این صفحه فقط گزارش می‌دهد و آزمایش می‌کند.',

  // ── Audit ────────────────────────────────────────────────────────────────
  'audit.title': 'گزارش رویدادها',
  'audit.explain':
    'فقط افزودنی است و با کلیدی مشتق‌شده از کلید اصلی زنجیرهٔ درهم‌سازی دارد. هیچ مسیری در آن نمی‌نویسد و هرگز نخواهد نوشت.',
  'audit.when': 'زمان',
  'audit.event': 'رویداد',
  'audit.outcome': 'نتیجه',
  'audit.client': 'کلاینت',
  'audit.meta': 'جزئیات',
  'audit.metaRaw': 'فراداده، دقیقاً همان‌طور که ذخیره شده است',
  'audit.filter': 'رویداد',
  'audit.filterAll': 'همهٔ رویدادها',
  'audit.more': 'قدیمی‌ترها',
  'audit.end': 'این تمام گزارش است.',
  'audit.verify': 'بررسی زنجیره',
  'audit.verifyOk': 'زنجیره روی {count} سطر درست است.',
  'audit.verifyBroken': 'زنجیره درست نیست. نخستین شکست در سطر {id}: {reason}.',
  'audit.verifyHint':
    'شکست در قدیمی‌ترین سطر باقی‌مانده بسیار محتمل‌تر است که تغییر PANEL_MASTER_KEY باشد تا دست‌کاری — درهم‌سازی سطرها کلیددار است، پس کلید دیگر همهٔ سطرها را یک‌جا باطل می‌کند، در حالی که دست‌کاری همه‌چیز پیش از سطر تغییر‌یافته را سالم می‌گذارد.',
  'audit.verifyMeaning':
    'شکست یعنی سطری با چیزی جز این پنل تغییر کرده، حذف شده یا افزوده شده است. گزارش نمی‌تواند خودش را تعمیر کند؛ یک پشتیبان بگیرید و مقایسه کنید.',

  // ── Resources ────────────────────────────────────────────────────────────
  'resources.title': 'منابع',
  'resources.memory': 'حافظه',
  'resources.cpu': 'پردازنده',
  'resources.disk': 'حجم',
  'resources.database': 'پایگاه داده',
  'resources.usedOfLimit': '{used} از {limit}',
  'resources.noLimit': 'این کانتینر سقفی گزارش نمی‌کند، پس درصدی برای نشان‌دادن وجود ندارد.',
  'resources.measuring': 'در حال اندازه‌گیری…',
  'resources.cpuOfQuota': '{percent} از {cores} هسته',
  'resources.hostWide':
    'این اعداد میزبان را توصیف می‌کنند نه پنل را: cgroup خوانده نشد، و میزبان بسیار بیشتر از سهم این کانتینر حافظه دارد.',
  'resources.available': '{available} آزاد',
  'resources.watchdog': 'هشدارها',
  'resources.watchdogOff': 'دیده‌بان خاموش است، پس چیزی پایش نمی‌شود.',
  'resources.armed': 'در حال پایش، هشدار در {threshold}',
  'resources.disarmedNoLimit':
    'خاموش: این کانتینر سقف حافظه گزارش نمی‌کند، پس چیزی نیست که درصدی از آن باشد.',
  'resources.disarmedUnavailable': 'خاموش: این عدد اینجا خواندنی نیست.',
  'resources.disarmedDisabled': 'خاموش: دیده‌بان غیرفعال است.',
  'resources.above': 'از {time} بالای آستانه',
  'resources.clearing':
    'از {time} زیر خط پاک‌شدن؛ پیام بازگشت وقتی فرستاده می‌شود که {window} در همین وضع بماند.',
  'resources.oomKills': '{count} فرایند به‌خاطر حافظه کشته شد',
  'resources.oomNoBaseline': 'شمارندهٔ کشتار هنوز خوانده نشده است.',
  'resources.uncleanRestart':
    'اجرای پیشین تمیز خاموش نشد. آخرین بار در {time} با {used} دیده شد.',
  'resources.cleanRestart': 'اجرای پیشین تمیز خاموش شد.',
  'resources.notChecked': 'اجرای پیشین بررسی نشد، چون دیده‌بان خاموش است.',
  'resources.sampledAt': 'نمونه‌برداری {time}',

  // ── Errors ───────────────────────────────────────────────────────────────
  'error.unauthenticated': 'وارد نشده‌اید.',
  'error.stepUpRequired': 'این کار به تأیید تازه نیاز دارد.',
  'error.csrfInvalid': 'درخواست برای ایمنی رد شد. صفحه را دوباره بارگذاری کنید و باز تلاش کنید.',
  'error.rateLimited': 'درخواست‌ها بیش از حد است. {seconds} ثانیه دیگر تلاش کنید.',
  'error.rateLimitedNoWait': 'درخواست‌ها بیش از حد است. اندکی صبر کنید و دوباره تلاش کنید.',
  'error.authInProgress': 'یک تلاش احرازهویت در جریان است.',
  'error.badCredentials': 'این اطلاعات پذیرفته نشد.',
  'error.weakPassword': 'این گذرواژه ضعیف یا بسیار رایج است.',
  'error.notFound': 'چنین چیزی وجود ندارد.',
  'error.conflict': 'این کار در وضعیت کنونی پنل ممکن نیست.',
  'error.tooLarge': 'این درخواست بزرگ‌تر از حد بود.',
  'error.insufficientStorage': 'روی حجم جای کافی برای پروژهٔ دیگری نیست. کمی فضا آزاد کنید و دوباره تلاش کنید.',
  'error.badRequest': 'پنل نتوانست این درخواست را بخواند.',
  'error.server': 'مشکلی در سرور رخ داد. دلیلش در لاگ است، نه اینجا.',
  'error.network': 'دسترسی به پنل ممکن نشد.',
  'error.unknown': 'مشکلی رخ داد.',

  // ── Not found ────────────────────────────────────────────────────────────
  'notFound.title': 'چنین صفحه‌ای نیست',
  'notFound.explain': 'این نشانی بخشی از پنل نیست.',
  'notFound.home': 'رفتن به پروژه‌ها',
};

export default fa;
