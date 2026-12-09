export const KEYWORD_DRV_SCAN = ["0208C181", "0208C141"];
export const KEYWORDS_MEDIA_ERROR = ["02081382", "02081342", "02081341", "02081381"];
export const KEYWORD_IO_TIMEOUT = ["22080541", "22080581", "22080181"];
export const KEYWORD_IO_ERROR = [
  "21080282", "22081881", "21080242", "22081882", "22081841",
  "22081842", "22080101", "22080141", "22081582", "22081682", "22081642",
];
export const KEYWORDS_HW_ERROR = ["21081242", "21081282", "21081241", "21081281"];
export const KEYWORD_SMART_ERROR = [
  "22084245", "12084203", "12084244", "12084205", "12084204",
  "12084284", "12084243", "22084285", "12084283",
];

export const KEYWORDS_1 = [
  "220A0187", "220A0185", "220A0148", "2208C187", "2208C107", "220A0188",
  ...KEYWORD_SMART_ERROR,
  ...KEYWORD_IO_ERROR,
  ...KEYWORD_IO_TIMEOUT,
  ...KEYWORDS_HW_ERROR,
  ...KEYWORDS_MEDIA_ERROR,
];

export const LD_REBUILD_START = ["020A8306", "020A8305", "020A8304"];
export const LD_REBUILD_CMPLT = ["020A8402", "020A0302"];
export const LD_REBUILD = [...LD_REBUILD_CMPLT, ...LD_REBUILD_START];

export const KEYWORDS_2 = [
  "220A0787", "320A4509", "22084202", "220A1182", "020AA142",
  "020AA281", "22080542", "02081781", "220A0749", "020AA182",
  ...KEYWORDS_MEDIA_ERROR,
  ...KEYWORDS_1,
  ...LD_REBUILD_START,
  ...LD_REBUILD_CMPLT,
];

export const DEB_KEYWORDS = ["M62:", "Drive Channel"];

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildCol7Regex(codes: string[]): RegExp {
  const joined = codes.map(escapeRegex).join("|");
  return new RegExp(`^\\s+\\S+\\s+\\S+\\s+\\S+\\s+\\S+\\s+\\S+\\s+\\S+\\s+(${joined})`);
}

function buildAnyRegex(codes: string[]): RegExp {
  return new RegExp(codes.map(escapeRegex).join("|"));
}

export const REGEX = {
  mediaErrorCol7: buildCol7Regex(KEYWORDS_MEDIA_ERROR),
  drvScanCol7: buildCol7Regex(KEYWORD_DRV_SCAN),
  pattern1Col7: buildCol7Regex(KEYWORDS_1),
  pattern2Col7: buildCol7Regex(KEYWORDS_2),
  drvErrCol7: buildCol7Regex(KEYWORDS_1),
  rebuildCol7: buildCol7Regex(LD_REBUILD),

  smartError: buildAnyRegex(KEYWORD_SMART_ERROR),
  ioError: buildAnyRegex(KEYWORD_IO_ERROR),
  ioTimeout: buildAnyRegex(KEYWORD_IO_TIMEOUT),
  hwError: buildAnyRegex(KEYWORDS_HW_ERROR),
  debKeyword: buildAnyRegex(DEB_KEYWORDS),

  rebuildStart: new RegExp(`(${LD_REBUILD_START.join("|")}).* ID:(?<LD>[0-9A-Fa-f]+)`),
  rebuildCmplt: new RegExp(`(${LD_REBUILD_CMPLT.join("|")}).* ID:(?<LD>[0-9A-Fa-f]+)`),

  dateTime: /(?<DateTime>\d{2}-\d{2}-\d{2}\s\d{2}:\d{2}:\d{2})/,
  scsiId: /ID:(?<ID>\d+)/,
  sectorHex: /0x(?<Hex>[0-9A-Fa-f]+)/,
  elapsedSec: /elapsed time (?<Sec>\d+) /,
  chlId1: /CH(?:L)?[:\s]+(?<Channel>\d+)\s+ID:(?<ID>\d+)/,
  chlId2: /SMART-CH?[\s]+(?<Channel>\d+)\s+ID:(?<ID>\d+)/,
  debM62: /M62: Chl (?<CHL>\d+) Id (?<ID>[0-9a-fA-F]+)/,
  debHighLatency: /Drive ChlNo:(?<CHL>\d+) ID:(?<ID>\d+)/,
  debDriveChannel: /Drive Channel - Chl\((?<CHL>\d+)\) Id\((?<ID>\d+)\)/,
};

export function parseLogDateTime(line: string): Date | null {
  const m = line.match(REGEX.dateTime);
  if (!m?.groups?.DateTime) return null;
  // 格式: yy-MM-dd HH:mm:ss
  const [datePart, timePart] = m.groups.DateTime.split(/\s+/);
  const [yy, mm, dd] = datePart.split("-").map(Number);
  const [hh, min, ss] = timePart.split(":").map(Number);
  return new Date(2000 + yy, mm - 1, dd, hh, min, ss);
}

/**
 * 格式化日誌層時間為 yy-MM-dd HH:mm:ss。
 * 注意：時間部分刻意用連字號（HH-mm-ss），與 parseLogDateTime 吃的原始日誌
 * 格式（HH:mm:ss）不同——這是忠於原版 LogParse.ps1 L1005 的
 * Get-Date -Format "yy-MM-dd HH-mm-ss"，保持與歷史 LogParse.log 可比對；
 * 輸出只進報表/日誌文字，不會再被 parseLogDateTime 解析，故不會產生不一致問題。勿改。
 */
export function formatLogDateTime(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const yy = String(d.getFullYear()).slice(-2);
  return `${yy}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

export function formatTimestamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export function formatDateYYYYMMDD(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}
