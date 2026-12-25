'use strict';

const { coerceOptionValue } = require('../shared/options');

const MAX_ROWS = 500;
const MAX_COLUMNS = 100;
const MAX_BYTES = 1024 * 1024;
const types = new Set(['string', 'text', 'number', 'boolean', 'select']);
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const safeName = s => typeof s === 'string' && s.trim() && s.length <= 128 && !/[\0\r\n]/.test(s)
  && !Object.hasOwn(Object.prototype, s) && s !== 'prototype';
const secret = /token|secret|password|api[_-]?key|credential|密码|密钥/i;

// RFC 4180 field boundaries, doubled quotes, CRLF and multiline text.
// A malformed quoted row is never silently split into additional actions.
function csvRecords(text) {
  const rows = [];
  let row = [], field = '', quoted = false, closed = false;
  function append() {
    if (row.length >= MAX_COLUMNS) throw new Error('列数超过 ' + MAX_COLUMNS);
    row.push(field);
    field = '';
    closed = false;
  }
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === undefined) throw new Error('CSV 引号未闭合');
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') { quoted = false; closed = true; }
      else field += c;
    } else if (c === ',' || c === '\n' || c === '\r' || c === undefined) {
      const empty = !row.length && !field && !closed && c !== ',';
      if (!empty) append();
      if (c !== ',') {
        if (!empty) rows.push(row);
        row = [];
        if (rows.length > MAX_ROWS + 1) throw new Error('数据超过 ' + MAX_ROWS + ' 行');
        if (c === '\r' && text[i + 1] === '\n') i++;
      }
    } else if (closed || (c === '"' && field)) throw new Error('CSV 第 ' + (rows.length + 1) + ' 条记录引号位置错误');
    else if (c === '"') quoted = true;
    else field += c;
  }
  return rows;
}

function parseTable(content, format) {
  if (typeof content !== 'string' || !content.trim() || Buffer.byteLength(content) > MAX_BYTES) {
    throw new Error('请提供非空的 UTF-8 表格原文，最多 1 MiB');
  }
  const text = content.replace(/^\uFEFF/, '');
  if (text.includes('\0')) throw new Error('表格含空字符，请检查文本编码');
  let columns, rows;
  if (format === 'csv') {
    const [header, ...data] = csvRecords(text);
    columns = (header || []).map(s => s.trim());
    rows = data.map((fields, i) => {
      if (fields.length !== columns.length) throw new Error('第 ' + (i + 1) + ' 行列数与表头不一致');
      return Object.fromEntries(fields.map((v, index) => [columns[index], v]));
    });
  } else if (format === 'json') {
    try { rows = JSON.parse(text); } catch { throw new Error('无法解析 JSON，请提供对象数组'); }
    if (!Array.isArray(rows) || !rows.every(plain)) throw new Error('JSON 必须是对象数组');
    columns = [...new Set(rows.flatMap(Object.keys))];
  } else throw new Error('format 应为 csv 或 json');
  if (!rows.length || rows.length > MAX_ROWS) throw new Error('表格应有 1 至 ' + MAX_ROWS + ' 行');
  if (!columns.length || columns.length > MAX_COLUMNS || columns.some(c => !safeName(c))
      || columns.length !== new Set(columns).size) throw new Error('列名缺失、重复、保留或超过 100 列');
  return { columns, rows };
}

function scalar(schema, value) {
  if (!['string', 'number', 'boolean'].includes(typeof value) || !String(value).trim()) throw new Error('缺失或为空');
  const s = String(value).trim();
  if (s.length > 8192) throw new Error('单元格超过 8192 字符');
  if (schema.type === 'boolean') {
    if (!/^(?:true|false|0|1)$/i.test(s)) throw new Error('只接受 true、false、1 或 0');
    value = /^(?:true|1)$/i.test(s);
  }
  if (schema.type === 'number') {
    value = Number(s);
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))
      || coerceOptionValue(schema, value) !== value) throw new Error('无效数字或超出参数范围');
  }
  if (schema.type === 'select' && !schema.choices?.some(c => String(c.value) === String(value))) throw new Error('不在可选范围内');
  return coerceOptionValue(schema, value);
}

function mapTable({ rows, columns }, flow, keyColumn, mapping = {}) {
  if (!plain(mapping)) throw new Error('mapping 需要参数到列名的对象');
  const schemas = [...(flow.params || []), ...(flow.options || [])];
  const available = schemas.filter(s => safeName(s.key) && types.has(s.type || 'string') && !secret.test(s.key)
    && schemas.filter(p => p.key === s.key).length === 1);
  const entries = Object.entries(mapping);
  const errors = [];
  const report = {
    columns, total: rows.length, errors,
    fields: available.map(s => ({ key: s.key, type: s.type || 'string', label: s.label || s.key })),
    first: null,
  };
  if (!columns.includes(keyColumn) || secret.test(keyColumn)) errors.push({ message: '请选择非敏感的行标识列' });
  if (!entries.length) errors.push({ message: '请至少映射一个参数' });
  for (const [key, column] of entries) {
    if (!available.some(p => p.key === key)) errors.push({ message: '参数不存在、重复、敏感或类型不支持 ' + key });
    if (!columns.includes(column) || secret.test(column)) errors.push({ message: '没有可用的列 ' + column });
  }
  if (new Set(entries.map(([, name]) => name)).size !== entries.length) errors.push({ message: '一列只可映射一个参数，避免修正时产生歧义' });
  if (errors.length) return { report, mapped: [] };
  const seen = new Set();
  const mapped = rows.map((row, index) => {
    const raw = row[keyColumn];
    const row_key = typeof raw === 'string' || Number.isSafeInteger(raw) ? String(raw).trim() : '';
    const problems = [];
    if (!row_key || /[\0\r\n]/.test(row_key) || row_key.length > 128) problems.push('行标识需为 1 至 128 个字符的单行文本或安全整数');
    else if (seen.has(row_key)) problems.push('行标识重复');
    seen.add(row_key);
    const options = {};
    for (const [key, column] of entries) {
      try { options[key] = scalar(available.find(p => p.key === key), row[column]); }
      catch (e) { problems.push(column + ' ' + e.message); }
    }
    if (problems.length) errors.push({ row: index + 1, row_key, message: problems.join('，') });
    return { row_key, options };
  });
  report.first = mapped[0];
  return { report, mapped };
}

function formatRows(rows, format = 'json') {
  if (format === 'json') return JSON.stringify(rows, null, 2);
  if (format !== 'csv') throw new Error('无效的导出格式');
  if (!rows.length) return '';
  const columns = Object.keys(rows[0]);
  function cell(value) {
    let text = value && typeof value === 'object' ? JSON.stringify(value) : String(value ?? '');
    if (/^[\s\u0000-\u001f]*[=+\-@＝＋－＠]/u.test(text) || /^[\t\r\n]/.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g, '""') + '"';
  }
  return '\uFEFF' + [columns, ...rows.map(row => columns.map(k => row[k]))].map(row => row.map(cell).join(',')).join('\r\n');
}

module.exports = { parseTable, mapTable, formatRows };
