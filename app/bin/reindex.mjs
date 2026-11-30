#!/usr/bin/env node
// 手工改完 memory/*.md 后重建索引：node bin/reindex.mjs [root]
import { rebuildIndex } from '../lib/index.js';
const root = process.argv[2] || process.env.HOME + '/.dsh';
console.log(`索引已重建：${rebuildIndex(root)} 条（root=${root}）`);
