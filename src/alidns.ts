const ALIDNS_HOST = "alidns.aliyuncs.com";
const ALIDNS_VERSION = "2015-01-09";
export const ALIDNS_DEFAULT_LINE = "default";
export const ALIDNS_DEFAULT_TTL = 600;
export const ALIDNS_MAX_TTL = 86400;

interface Credentials {
  accessKeyId: string;
  accessKeySecret: string;
}

interface LineOption {
  id: string;
  name: string;
}

interface AliLine {
  id: string;
  name: string;
  value: string;
  path: LineOption[];
}

interface SupportLine {
  LineCode: string;
  LineName?: string;
  LineDisplayName?: string;
  FatherCode?: string;
}

interface AliRecord {
  RecordId: string;
  DomainName?: string;
  RR: string;
  Type: string;
  Value: string;
  TTL: number;
  Line: string;
  Locked?: boolean;
  Status?: string;
}

interface RecordOptions {
  domain: string;
  rr: string;
  type: "A" | "AAAA";
  line: string;
  recordId?: string;
  ttl: number;
}

class AliDNSError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "AliDNSError";
  }
}

// RFC 3986 encoding required by the ACS3 canonical query string.
function encode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, char =>
    "%" + char.charCodeAt(0).toString(16).toUpperCase(),
  );
}

// Exported for signature tests; `now` and `nonce` are fixed there.
export function signRequest(
  credentials: Credentials,
  action: string,
  params: Record<string, string | number | undefined>,
  now = new Date(),
  nonce?: string,
): { url: string; headers: Record<string, string> } {
  const crypto = require("crypto");
  const sha256 = (input: string) => crypto.createHash("sha256").update(input).digest("hex");
  const query: Record<string, string> = {};
  for (const key of Object.keys(params)) {
    if (params[key] !== undefined) query[key] = String(params[key]);
  }
  const queryString = Object.keys(query).sort()
    .map(key => encode(key) + "=" + encode(query[key])).join("&");
  const headers: Record<string, string> = {
    host: ALIDNS_HOST,
    "x-acs-action": action,
    "x-acs-content-sha256": sha256(""),
    "x-acs-date": now.toISOString().replace(/\.\d{3}Z$/, "Z"),
    "x-acs-signature-nonce": nonce ?? crypto.randomBytes(16).toString("hex"),
    "x-acs-version": ALIDNS_VERSION,
  };
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map(name => name + ":" + headers[name] + "\n").join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = ["POST", "/", queryString, canonicalHeaders, signedHeaders, headers["x-acs-content-sha256"]].join("\n");
  const algorithm = "ACS3-HMAC-SHA256";
  const signature = crypto.createHmac("sha256", credentials.accessKeySecret)
    .update(algorithm + "\n" + sha256(canonicalRequest)).digest("hex");
  headers.authorization =
    `${algorithm} Credential=${credentials.accessKeyId},SignedHeaders=${signedHeaders},Signature=${signature}`;
  return { url: `https://${ALIDNS_HOST}/${queryString ? "?" + queryString : ""}`, headers };
}

async function request<T>(
  credentials: Credentials,
  action: string,
  params: Record<string, string | number | undefined>,
): Promise<T> {
  const { url, headers } = signRequest(credentials, action, params);
  const response = await fetch(url, { method: "POST", headers, redirect: "error" });
  const data = await response.json().catch(() => null);
  if (data?.Code) {
    throw new AliDNSError(
      data.Code,
      `阿里云 DNS ${action}: ${data.Code} ${data.Message || ""}`.trim() +
        (data.RequestId ? ` (RequestId: ${data.RequestId})` : ""),
    );
  }
  if (!response.ok || !data) {
    throw new Error(`阿里云 DNS ${action}: HTTP ${response.status} 或响应格式异常`);
  }
  return data;
}

export async function listAliDNSLines(credentials: Credentials, domain: string): Promise<AliLine[]> {
  const data = await request<{ RecordLines?: { RecordLine?: SupportLine[] } }>(
    credentials, "DescribeSupportLines", { DomainName: domain, Lang: "zh" },
  );
  const items = data.RecordLines?.RecordLine;
  if (!Array.isArray(items)) throw new Error("阿里云 DNS 线路列表响应格式异常");
  const byCode = new Map<string, SupportLine>();
  for (const line of items) {
    if (line && line.LineCode && !byCode.has(line.LineCode)) byCode.set(line.LineCode, line);
  }
  const lines: AliLine[] = [];
  for (const line of byCode.values()) {
    const path: LineOption[] = [];
    const seen = new Set<string>();
    let current: SupportLine | undefined = line;
    while (current && !seen.has(current.LineCode)) {
      seen.add(current.LineCode);
      path.unshift({ id: current.LineCode, name: current.LineName || current.LineDisplayName || current.LineCode });
      current = current.FatherCode ? byCode.get(current.FatherCode) : undefined;
    }
    // Child labels may repeat the parent's label as a prefix, which is
    // already shown in the preceding selector.
    const labels = new Set<string>();
    const displayPath = path.map(({ id, name }) => {
      const parts = name.split("_");
      while (parts.length > 1 && labels.has(parts[0])) parts.shift();
      const label = parts.join("_");
      labels.add(label);
      return { id, name: label };
    });
    lines.push({ id: line.LineCode, name: displayPath[displayPath.length - 1].name, value: line.LineCode, path: displayPath });
  }
  return lines;
}

async function describeRecord(credentials: Credentials, recordId: string): Promise<AliRecord> {
  return request<AliRecord>(credentials, "DescribeDomainRecordInfo", { RecordId: recordId });
}

async function findRecords(credentials: Credentials, options: RecordOptions): Promise<AliRecord[]> {
  const records: AliRecord[] = [];
  const pageSize = 500;
  for (let page = 1; ; page++) {
    const data = await request<{ TotalCount?: number; DomainRecords?: { Record?: AliRecord[] } }>(
      credentials, "DescribeDomainRecords", {
        DomainName: options.domain,
        RRKeyWord: options.rr,
        Type: options.type,
        Line: options.line,
        PageNumber: page,
        PageSize: pageSize,
      },
    );
    const items = data.DomainRecords?.Record;
    if (!Array.isArray(items)) throw new Error("阿里云 DNS 解析记录列表响应格式异常");
    for (const record of items) {
      // RRKeyWord is a fuzzy match, so filter for the exact host here.
      if (record.RR.toLowerCase() === options.rr && record.Type === options.type && record.Line === options.line) {
        records.push(record);
        if (records.length === 2) return records;
      }
    }
    const total = data.TotalCount;
    if (items.length < pageSize || (typeof total === "number" && page * pageSize >= total)) break;
  }
  return records;
}

export async function syncAliDNSRecord(
  credentials: Credentials,
  options: RecordOptions,
  ip: string,
  claimedRecords: Set<string>,
  recentlyCreatedId?: string,
): Promise<{ action: "create" | "update" | "skip"; id: string }> {
  const { domain, rr, type, line, recordId, ttl } = options;
  const sameDomain = (record: AliRecord) =>
    !record.DomainName || record.DomainName.toLowerCase().replace(/\.$/, "") === domain;
  // An explicit ID can move a record to a new line. For records matched by
  // name, keep other lines untouched.
  let record: AliRecord | undefined;
  if (recordId !== undefined) {
    record = await describeRecord(credentials, recordId);
    if (String(record.RecordId) !== recordId || !sameDomain(record) ||
        record.RR.toLowerCase() !== rr || record.Type !== type) {
      throw new Error("阿里云记录 ID 与配置的解析域名、主机名或记录类型不匹配");
    }
  } else {
    const matches = await findRecords(credentials, options);
    if (matches.length > 1) {
      throw new Error("阿里云 DNS 同名、同类型、同线路有多条记录，请填写阿里云记录 ID");
    }
    record = matches[0];
    // A newly created record may not be searchable right away.
    if (!record && recentlyCreatedId) {
      record = await describeRecord(credentials, recentlyCreatedId);
      if (!sameDomain(record) || record.RR.toLowerCase() !== rr || record.Type !== type || record.Line !== line) {
        throw new Error("阿里云 DNS 刚创建的记录已变更，请稍后重试");
      }
    }
  }

  if (!record) {
    const created = await request<{ RecordId: string }>(credentials, "AddDomainRecord", {
      DomainName: domain, RR: rr, Type: type, Value: ip, TTL: ttl, Line: line,
    });
    const id = String(created.RecordId);
    claimedRecords.add(`${domain}#${id}`);
    return { action: "create", id };
  }

  const id = String(record.RecordId);
  const claim = `${domain}#${id}`;
  if (claimedRecords.has(claim)) throw new Error("多条 DDNS 配置指向同一个阿里云解析记录");
  claimedRecords.add(claim);

  if (record.Value === ip && record.TTL === ttl && record.Line === line) return { action: "skip", id };
  if (record.Locked) throw new Error("阿里云解析记录已锁定，无法更新");
  // UpdateDomainRecord requires RR, Type and Value even when unchanged.
  await request(credentials, "UpdateDomainRecord", {
    RecordId: id, RR: record.RR, Type: type, Value: ip, TTL: ttl, Line: line,
  });
  return { action: "update", id };
}
