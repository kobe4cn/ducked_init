// app/lib/upload-preview-options.ts —— 上传前预览（#727，ADR-0037）提交的读取选项 JSON：登记时的 hidden options 与「重新预览」共用。
// 结构性选项（编码 / 分隔符 / 表头 / 跳过行数）与上次预览的识别结果不同时不带 columns：列名与列数会变，交给服务端按新选项自动识别；
// 只改了列类型才带 columns（read_csv 要求列齐全、顺序与识别出的一致）。
// parquet 没有可改的选项，options 只有 format；xlsx 只能改「第一行是表头」，options 只有 format 与 header（#1648）——
// csv 专有的字段（encoding / delim / skip / columns）不能带进这两种格式，服务端 parseUploadOptions 虽然认得这些键，但读法用不上
import type { UploadFormat } from '~/.server/pipeline/source-engine';

export interface PreviewResultLike {
  format: UploadFormat;
  /** 以下 csv 专有（xlsx 只有 header，parquet 都没有） */
  encoding?: 'utf-8' | 'gbk';
  delim?: string;
  header?: boolean;
  skip?: number;
  columns: { name: string; type: string }[];
}

export interface PreviewChoices {
  encoding: 'utf-8' | 'gbk';
  delim: string;
  header: boolean;
  /** 输入框里的原文 */
  skip: string;
  types: Record<string, string>;
}

/** 结构性选项是否与上次预览的识别结果不同（不同就要重新预览，列会变）：
 * parquet 没有可改的选项恒为 false；xlsx 只有表头；csv 是编码 / 分隔符 / 表头 / 跳过行数 */
export function structureChanged(result: PreviewResultLike, c: PreviewChoices): boolean {
  if (result.format === 'parquet') return false;
  if (result.format === 'xlsx') return c.header !== result.header;
  return c.encoding !== result.encoding || c.delim !== result.delim || c.header !== result.header || c.skip !== String(result.skip);
}

/** 选项 JSON（键是表名）；还没有预览结果时为空串，服务端照自动识别。按格式生成：
 * parquet 只有 format，xlsx 只有 format 与 header（改了表头没重新预览时带改后的值、不带 columns，服务端照新值读），csv 照旧 */
export function uploadOptionsJson(table: string, result: PreviewResultLike | null, c: PreviewChoices): string {
  if (!result) return '';
  if (result.format === 'parquet') return JSON.stringify({ [table]: { format: 'parquet' } });
  if (result.format === 'xlsx') return JSON.stringify({ [table]: { format: 'xlsx', header: c.header } });
  const skipNum = Number(c.skip);
  const skip = Number.isInteger(skipNum) && skipNum >= 0 && skipNum <= 1000 ? skipNum : result.skip ?? 0;
  const columns = structureChanged(result, c)
    ? undefined
    : Object.fromEntries(result.columns.map(col => [col.name, c.types[col.name] ?? col.type]));
  return JSON.stringify({ [table]: { encoding: c.encoding, delim: c.delim, header: c.header, skip, ...(columns && { columns }) } });
}
