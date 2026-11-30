// scripts/eval-requirements/conversation-env.ts —— 按整条对话评测的环境开关（#1439）：不带 --conversation 时本文件不会被 import，
// eval:requirements 原来的行为（读 .env 连开发库）完全不变。带 --conversation 时 conversation.ts 把它作为第一个 import——
// source-fixtures 在模块顶层就读 TEST_SOURCE_DATABASE_URL（SOURCE_DB_URL），ESM 按 import 顺序执行，env 必须先改好。
// 基准值照 vitest.config.ts：测试库、本地临时目录作数据湖与源文件目录、固定的主密钥；node --env-file 的值不会覆盖 shell 已有的变量，
// 这里直接赋值的三项（平台库、数据湖、对象存储开关之外的三项）要盖掉 .env 的开发库值。
// vitest 里不生效（测试文件也会 import 到本文件）：worker 的库与目录由 vitest.config.ts + setup-env.ts 按后缀配好，改了反而指错库
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (!process.env.VITEST_POOL_ID) {
  // 平台库一律改连测试库（shell 已给的 TEST_PLATFORM_DATABASE_URL 优先，沙箱里带票号后缀）；没有时用与 vitest.config.ts 相同的缺省
  process.env.PLATFORM_DATABASE_URL =
    process.env.TEST_PLATFORM_DATABASE_URL ?? 'postgres://crm:crm@localhost:5432/crm_platform_test';
  // identity 夹具会 DROP / 重建源库里的 schema，绝不能指向开发源库：shell 已有值时保留，没有时用与 vitest.config.ts 相同的缺省
  process.env.TEST_SOURCE_DATABASE_URL ??= 'postgres://crm:crm@localhost:5432/crm_source_test';
  // 租户数据湖与文件类数据源的目录：本地临时目录，不碰开发湖（.env 的 PLATFORM_LAKE_URI 被盖掉）
  process.env.PLATFORM_LAKE_URI = join(tmpdir(), 'crm_platform_eval_lake');
  process.env.PLATFORM_SOURCE_FILES_DIR ??= join(tmpdir(), 'crm_platform_eval_sources');
  // 凭据信封加密的主密钥：没有时用测试同款固定值（.env 的开发 Key 已有时保留，复用旧租户时解密才一致）
  process.env.PLATFORM_MASTER_KEY ??= Buffer.alloc(32, 7).toString('base64');
  // 与夹具、产品默认一致的其余基准值（vitest.config.ts 的同名项）
  process.env.SOURCE_LARGE_TABLE_ROWS ??= '1000';
  process.env.SOURCE_CONNECT_TIMEOUT_SECONDS ??= '20';
  process.env.SOURCE_CONNECT_RETRIES ??= '2';
  process.env.LAKE_CONNECT_TIMEOUT_SECONDS ??= '15';
  process.env.LAKE_CONNECT_RETRIES ??= '2';
  // 首次合并不自动启用默认模板（#997，与 vitest 同款）：模板定义会往目录里加 gold.* 条目，评测目录要保持只有黄金目录
  process.env.CRM_TEST_SKIP_DEFAULT_TEMPLATES = '1';
  // 对象存储上的隔离 lake（TEST_S3_LAKE_URI）需要平台账号：与 vitest.config.ts 相同的本地开发账号
  if (process.env.TEST_S3_LAKE_URI) {
    process.env.S3_ACCESS_KEY ??= 'crm';
    process.env.S3_SECRET_KEY ??= 'crm-secret';
  }
}
