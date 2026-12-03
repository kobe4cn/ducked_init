// scripts/fmcg-seed/business-notes.ts —— setup.ts 的 knowledge 步写入实体业务说明（#1569），单独成模块：setup.ts 有顶层 await 和
// parseArgs（缺 --tenant 直接 throw），测试 import 它就会执行整个脚本。说明正文在 business-notes.yaml（数据文件，改口径只改它）；
// 已是同一内容（去掉首尾空白后比较）的跳过，重跑幂等，返回实际写入的条数。
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { saveBusinessNote, currentTargetNotes } from '../../app/.server/business-notes';
import { getDb } from '../../app/.server/db/client';
import type { CurrentMember } from '../../app/.server/auth';

const HERE = dirname(fileURLToPath(import.meta.url));

/** business-notes.yaml 的一个条目：target 是目录条目标识（entity:order 这样的 targetId） */
export interface BusinessNoteSeed { target: string; note: string }

/** 读 business-notes.yaml（数据文件与逻辑分开，测试直接传 notes 时不读文件） */
export function loadBusinessNotes(): BusinessNoteSeed[] {
  return parse(readFileSync(join(HERE, 'business-notes.yaml'), 'utf8')) as BusinessNoteSeed[];
}

/**
 * 把说明逐条写到目标上（saveBusinessNote 自带 catalogTx，记目录版本与审计 business_note.updated）：
 * 目标当前说明（含已清空的空串）去掉首尾空白后与要写的相同就跳过，重跑不新增行。返回实际写入的条数
 */
export async function applyBusinessNotes(actor: CurrentMember, notes: BusinessNoteSeed[] = loadBusinessNotes()): Promise<number> {
  const current = await currentTargetNotes(getDb(), actor.tenant.id);
  let written = 0;
  for (const { target, note } of notes) {
    const body = note.trim();
    if (current.get(target)?.note.trim() === body) continue;
    await saveBusinessNote(actor, { targetId: target, note: body });
    written++;
  }
  return written;
}
