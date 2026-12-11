/* 人类知识树整树入库的手动入口（幂等，可反复执行）。
   用法：host 目录 node src/import-knowledge-map.ts
   打开 config.json 配置的档案库，把 docs/gpt/human-knowledge-map-seed.json（上游 lishifu233/human-knowledge-map，MIT）
   整树写入 classic_nodes，并确保 node_bindings 表。相同完整路径沿用已有 ID（不新建重复节点），
   既有节点的路径/kind、topic_labels 挂接与权重、主题 ID、证据一律不动。
   注意：本轮规格要求暂不迁移正式档案库——本脚本只供部署者决定入库时手动执行，不要随手对正式库跑。
   服务器也有两处懒入库（首次 browse_nodes、/api/node-bindings），跑不跑本脚本都不影响正确性。 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from './db.ts';
import { ensureKnowledgeMap } from './knowledge-map.ts';

const HOST_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const cfg = JSON.parse(readFileSync(join(HOST_ROOT, 'config.json'), 'utf8')) as { dbPath: string };
const dbPath = join(HOST_ROOT, cfg.dbPath);
const db = open(dbPath);
const added = ensureKnowledgeMap(db);
const total = (db.prepare('SELECT COUNT(*) AS n FROM classic_nodes').get() as { n: number }).n;
console.log(`knowledge-map import done: db=${dbPath}, added=${added}, classic_nodes total=${total}`);