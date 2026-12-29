'use strict';

const { add, exec, pin, prop } = require('./_define');

/* ───────────────────────── 文件与网络 ───────────────────────── */

add({
  type: 'system.http', title: 'HTTP 请求', category: '文件与网络', icon: 'globe',
  description: '发送 HTTP 请求并返回状态码与响应内容，支持 {变量名} 模板替换，可用于上报统计、读写配置或调用本地 Sidecar 服务。',
  execOutputs: [exec('then', '成功'), exec('failed', '失败')],
  dataInputs: [pin('url', 'URL', 'string', ''), pin('body', '请求体', 'string', '')],
  dataOutputs: [pin('status', '状态码', 'number'), pin('body', '响应体', 'string'), pin('json', 'JSON', 'json'), pin('error', '错误', 'string')],
  props: [
    prop('method', '方法', 'select', 'GET', { options: [
      { value: 'GET', label: 'GET' }, { value: 'POST', label: 'POST' },
      { value: 'PUT', label: 'PUT' }, { value: 'DELETE', label: 'DELETE' },
    ] }),
    prop('url', 'URL', 'text', '', { placeholder: 'http://127.0.0.1:8765/api 或支持 {变量名}' }),
    prop('headers', '请求头 JSON', 'json', '{}', { help: '支持 {变量名} 模板替换' }),
    prop('body', '请求体', 'textarea', '', { placeholder: '支持 {变量名}，如 {"x": {target_x}, "y": {target_y}}' }),
    prop('timeout', '超时(秒)', 'number', 15, { min: 0.05, max: 120, step: 0.5 }),
    prop('maxBytes', '响应上限(字节)', 'number', 524288, { min: 1024, max: 5242880, step: 1024 }),
    prop('silent', '静默日志', 'bool', false, { help: '开启后成功请求仅记录 debug 级别日志，避免高频调用刷屏（失败仍按 error 报错）' }),
  ],
  keywords: 'http api web sidecar 请求 接口 上报 本地服务',
});

add({
  type: 'system.run_program', title: '运行程序', category: '文件与网络', icon: 'terminal-square',
  description: '启动外部程序或命令（例如重启游戏、运行脚本）。',
  execOutputs: [exec('then', '完成'), exec('failed', '失败')],
  dataOutputs: [pin('exitCode', '退出码', 'number'), pin('stdout', '输出', 'string'), pin('stderr', '错误输出', 'string')],
  props: [
    prop('command', '命令行', 'textarea', '', { placeholder: '例如: start "" "D:/Game/game.exe"', help: '直接调用 powershell.exe 时仅在子进程的 PSModulePath 中优先使用 Windows PowerShell 系统模块，保留自定义路径。pwsh 和其他程序照常继承环境。' }),
    prop('cwd', '工作目录', 'text', ''),
    prop('wait', '等待结束', 'bool', false, { help: '关闭时只确认命令解释器已启动。需要检查脚本退出码、stdout 和 stderr 时请开启。' }),
    prop('timeout', '超时(秒)', 'number', 30, { min: 1, max: 600, step: 1 }),
  ],
  keywords: 'run program exec command PowerShell PSModulePath 运行 程序 命令 启动',
});

add({
  type: 'system.notify', title: '提示与日志', category: '文件与网络', icon: 'bell',
  description: '在运行日志中提示一条消息，可选播放系统提示音。',
  execOutputs: [exec('then', '完成')],
  props: [
    prop('message', '消息', 'textarea', '任务已完成', { placeholder: '支持 {变量名}' }),
    prop('level', '级别', 'select', 'success', { options: [
      { value: 'info', label: '信息' }, { value: 'success', label: '成功' },
      { value: 'warn', label: '警告' }, { value: 'error', label: '错误' },
    ] }),
    prop('beep', '播放提示音', 'bool', false),
  ],
  keywords: 'notify log beep 提示 通知 声音',
});

add({
  type: 'system.clipboard_set', title: '写入剪贴板', category: '文件与网络', icon: 'clipboard-copy',
  description: '把文本写入系统剪贴板。',
  execOutputs: [exec('then', '完成')],
  dataInputs: [pin('text', '文本', 'string', '')],
  props: [prop('text', '文本', 'textarea', '', { placeholder: '支持 {变量名}' })],
  keywords: 'clipboard copy 剪贴板 复制',
});

add({
  type: 'system.clipboard_get', title: '读取剪贴板', category: '文件与网络', icon: 'clipboard',
  description: '读取系统剪贴板文本。',
  execInput: false,
  dataOutputs: [pin('text', '文本', 'string')],
  keywords: 'clipboard paste 剪贴板 读取',
});

add({
  type: 'system.schedule_run', title: '建立定时再运行任务', category: '文件与网络', icon: 'clock',
  description: '按指定延迟秒数或目标时间戳建立持久化定时任务，到点后自动重新启动当前（或指定）任务流。子会话忙碌时自动顺延；启动失败或任务失败时按 1/3/10/30/60 分钟重试，手动停止则不重试。',
  execOutputs: [exec('scheduled', '已建立定时'), exec('skipped', '已跳过'), exec('failed', '失败')],
  dataInputs: [
    pin('enabled', '启用定时', 'boolean', true),
    pin('delaySeconds', '延迟秒数', 'number', 0),
    pin('runAtMs', '目标时间戳(ms)', 'number', 0),
    pin('reason', '触发说明', 'string', ''),
  ],
  dataOutputs: [
    pin('scheduleId', '定时ID', 'string'),
    pin('runAtMs', '触发时间戳', 'number'),
    pin('runAtText', '触发时间', 'string'),
    pin('delaySeconds', '等待秒数', 'number'),
  ],
  props: [
    prop('flowId', '目标任务流（留空=当前主流程）', 'flow', ''),
    prop('delaySeconds', '默认延迟(秒)', 'number', 1800, { min: 0, max: 604800, step: 10 }),
    prop('bufferSeconds', '额外缓冲(秒)', 'number', 15, { min: 0, max: 3600, step: 5 }),
    prop('minDelaySeconds', '最小保护间隔(秒)', 'number', 30, { min: 5, max: 3600, step: 5 }),
    prop('replaceExisting', '覆盖同流程旧定时', 'bool', true),
    prop('conflict_policy', '资源占用时', 'select', 'fail', { options: [
      { value: 'fail', label: '记录失败' }, { value: 'skip', label: '跳过当次' }, { value: 'wait', label: '限时等待' },
    ], help: '定时触发遇到前台、子会话、目标或同流程冲突时执行。选「记录失败」时，子会话忙碌会自动顺延，运行失败会按 1/3/10/30/60 分钟重试。选跳过或限时等待时，只在运行尚未被接受时等待，过期即跳过，失败不重试。' }),
    prop('wait_limit_sec', '最长等待(秒)', 'number', 60, { min: 1, max: 86400, step: 1, help: '仅限时等待生效。可在自动任务中心预览未来 24 小时占用。' }),
    prop('reason', '触发说明', 'text', '生产队列完成自动复跑'),
  ],
  keywords: 'schedule timer repeat cron 定时 计划 自动重复 再生产',
});

add({
  type: 'system.sidecar', title: '受管本地服务 (Sidecar)', category: '文件与网络', icon: 'server',
  description: '确保、启动、探活或停止已在「设置 → 本地服务」注册的外部辅助服务，输出服务根地址 url，并在服务配置了 on_run_end_url 时自动登记任务结束/急停清理回调。',
  execOutputs: [exec('then', '就绪/成功'), exec('failed', '失败')],
  dataInputs: [pin('sidecarId', '服务 ID', 'string', '')],
  dataOutputs: [
    pin('ok', '成功', 'boolean'),
    pin('status', '状态', 'string'),
    pin('url', '服务地址', 'string'),
    pin('pid', 'PID', 'number'),
    pin('health', '健康详情', 'json'),
    pin('error', '错误', 'string'),
  ],
  props: [
    prop('sidecarId', '服务 ID', 'text', '', { placeholder: '如 sidecar_map_bridge' }),
    prop('action', '操作', 'select', 'ensure', { options: [
      { value: 'ensure', label: '确保就绪（先探活，未运行则拉起）' },
      { value: 'health', label: '仅健康检查' },
      { value: 'start', label: '启动服务' },
      { value: 'stop', label: '停止服务' },
    ] }),
  ],
  keywords: 'sidecar service bridge plugin external daemon 本地服务 外部工具 定位器 桥接',
});

add({
  type: 'system.hud', title: '悬浮状态条 (HUD)', category: '文件与网络', icon: 'monitor',
  description: '在屏幕顶/底部显示不抢焦点、鼠标穿透的轻量悬浮提示条（适合全屏前台跑图时展示当前进度与提醒）。',
  execOutputs: [exec('then', '完成')],
  dataInputs: [pin('text', '显示文本', 'string', '')],
  props: [
    prop('action', '动作', 'select', 'show', { options: [
      { value: 'show', label: '显示 / 更新悬浮条' },
      { value: 'hide', label: '隐藏悬浮条' },
    ] }),
    prop('text', '显示文本', 'text', '', { placeholder: '支持 {变量名}，如：区域A #1 · 已发现 {found_count} 处' }),
    prop('color', '强调色', 'color', '#22c55e'),
    prop('anchor', '停靠位置', 'select', 'top-center', { options: [
      { value: 'top-center', label: '顶部居中' },
      { value: 'top-right', label: '顶部靠右' },
      { value: 'bottom-center', label: '底部居中' },
      { value: 'bottom-right', label: '底部靠右' },
    ] }),
    prop('ttlMs', '自动隐藏(毫秒，0=常驻)', 'number', 6000, { min: 0, max: 600000, step: 500 }),
  ],
  keywords: 'hud overlay toast status floating 悬浮 状态条 提示 穿透',
});

