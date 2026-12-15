import type { DeviceController } from '../device/controller';
import { $, h } from '../ui/dom';
import { currentLang } from '../i18n';
import { compareVersions, type Model } from './catalog';
import { checkCatalog, checkDigest, chinaPage, firmwareStatus, globalPage, inspectFile, type CheckResult, type Source } from './check';
import './panel.css';

const manualZh = 'https://www.fnirsi.com.cn/uploads/file1/20261201/117bd5d0da3031bd31bfaf1e056ec4c91796092865699.pdf#page=18';
const manualEn = 'https://cdn.shopify.com/s/files/1/0694/8310/2426/files/DPS-150P_Manual_28P_V1.0_EN.pdf?v=1788950376#page=19';
const external = (text: string, href: string) =>
  h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text);
const button = (id: string, text: string) => h('button', { id, type: 'button' }, text);

function appUpdate() {
  const check = button('app-check', '检查网页更新');
  const status = h('span', { role: 'status' });
  $('#settings-about').append(h('div', { class: 'update-actions' }, check, status));
  check.onclick = async () => {
    status.textContent = '正在检查站点版本…';
    check.disabled = true;
    try {
      const res = await fetch('/version.json', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw Error();
      const { version } = await res.json();
      const diff = typeof version === 'string' ? compareVersions(version, __APP_VERSION__) : null;
      if (diff === null) throw Error();
      if (diff > 0) {
        status.replaceChildren(external('在新标签页打开 v' + version, '/?v=' + encodeURIComponent(version) + location.hash),
          ' · 当前采集不会中断');
      } else status.textContent = '当前页面已是本站最新版本 · v' + __APP_VERSION__;
    } catch {
      status.textContent = '暂时无法检查网页版本，请稍后重试。';
    } finally { check.disabled = false; }
  };
}

function localCheck(model: Model) {
  const input = h('input', { type: 'file', id: 'fw-file', accept: '.zip,.bin,.hex,.dfu,.fw,.upd' });
  const ref = h('input', { type: 'text', id: 'fw-reference', spellcheck: 'false', autocomplete: 'off',
    placeholder: '如有厂家提供的 SHA-256，请粘贴在这里' });
  const result = h('div', { class: 'fw-file-info' });
  const message = h('div', { role: 'status' });
  let hash = '';
  ref.oninput = () => {
    if (!hash) return;
    const match = checkDigest(hash, ref.value);
    message.className = match === 'same' ? 'fw-ok' : 'fw-caution';
    message.textContent = {
      same: '与输入的校验值一致。升级前仍须核对硬件版本和文件来源。',
      absent: '缺少厂家校验值，无法确认固件内容。',
      different: '校验值不一致，请勿使用此文件。',
      invalid: 'SHA-256 应为 64 位十六进制字符。',
    }[match];
  };
  input.onchange = async () => {
    const file = input.files?.[0];
    hash = '';
    result.replaceChildren();
    message.textContent = '';
    if (!file) return;
    try {
      const data = await inspectFile(file, model);
      if (input.files?.[0] !== file) return;
      hash = data.hash;
      result.replaceChildren(h('span', {}, file.name + ' · ' + file.size.toLocaleString() + ' B'),
        h('code', {}, 'SHA-256  ' + hash));
      if (data.archive) result.append(h('span', { class: 'fw-caution' }, '压缩包须先完整解压，禁止把 ZIP 直接拷入升级盘。'));
      if (!data.named) result.append(h('span', { class: 'fw-caution' }, '文件名中没有设备型号，请向厂家核实。'));
      ref.dispatchEvent(new Event('input'));
    } catch (err) {
      if (input.files?.[0] !== file) return;
      message.className = 'fw-caution';
      message.textContent = err instanceof Error ? err.message : '文件读取失败。';
    }
  };
  return h('details', { class: 'fw-details' }, h('summary', {}, '核对本地固件文件'),
    h('p', {}, '文件只在浏览器内计算摘要，不会上传或写入设备。'),
    h('label', { for: input.id }, '选择固件或官方压缩包'), input, result,
    h('label', { for: ref.id }, '厂家校验值（选填）'), ref, message);
}

function upgradeGuide(model: Model) {
  const windows = /Windows NT 10\./i.test(navigator.userAgent);
  const steps = h('ol', {},
    h('li', {}, '在 Windows 10/11 电脑上核对设备型号、硬件版本和厂家说明，完整解压匹配的官方固件包。'),
    h('li', {}, '保存记录，确认设备已停止输出并断开上位机连接。'),
    h('li', {}, '按住 DPS-150P 的 M 键，通过 Micro USB 数据线连接电脑，等待系统识别出设备升级盘。'),
    h('li', {}, '用资源管理器将解压后的固件复制到设备升级盘。等待设备完成升级并重启，再重新连接核对 FW 版本。'));
  const guide = h('details', { class: 'fw-details', id: 'fw-guide' },
    h('summary', {}, 'Windows 本地升级指引'),
    h('p', { class: 'fw-caution' }, windows
      ? '请按厂家手册在 Windows 10/11 操作。网页不发送 BOOT 或刷写指令。'
      : '当前系统仅支持检查。请在 Windows 10/11 上完成升级，使用 macOS 刷写可能导致设备损坏。'));
  if (model === 'DPS-150P') guide.append(steps, external('DPS-150P 中文手册 ↗', manualZh), ' · ', external('英文手册 ↗', manualEn));
  else guide.append(h('p', {}, '请查阅 DPS-150 对应的手册，勿使用 DPS-150P 的固件。'), external('打开官方手册中心 ↗', globalPage));
  return guide;
}

export function mountUpdates(device: DeviceController) {
  const label = currentLang() === 'en' ? 'Firmware' : '固件升级';
  const footer = button('fw-open', label);
  $('#ft-fw').after(footer);
  const open = button('fw-settings', label);
  $('#settings-device').append(h('div', { class: 'update-actions' }, open, '检查官网版本 · 核对本地文件'));
  appUpdate();

  const dismiss = button('fw-close', '关闭');
  const check = button('fw-check', '检查官网固件');
  check.className = 'primary';
  const modelField = h('select', { id: 'fw-model', 'aria-label': '电源型号' },
    ...['DPS-150P','DPS-150'].map(name => h('option', { value: name }, name)));
  const info = h('span', { id: 'fw-info' });
  const status = h('strong', { id: 'fw-status', role: 'status' });
  const catalog = h('div', { class: 'fw-catalog' });
  const local = h('div', {});
  const platform = h('p', { class: 'fw-caution' },
    '厂家仅支持 Windows 10/11 本地升级。请勿在 macOS 上刷写。');
  const dialog = h('dialog', { id: 'fw-dialog', 'aria-labelledby': 'fw-title' },
    h('div', { class: 'fw-heading' }, h('h2', { id: 'fw-title' }, '设备固件升级'), dismiss),
    h('div', { class: 'fw-identity' }, modelField, info),
    h('div', { class: 'fw-cards' }, h('div', { class: 'fw-heading' }, status, check), catalog),
    platform, local);
  document.body.append(dialog);
  const names = { cn: '中国官网', global: '国际官网' };
  const sources: Source[] = ['cn', 'global'];
  let model: Model = 'DPS-150P';
  let checking: AbortController | undefined;
  let result: CheckResult = {};
  let checked = '';
  let fw: string | undefined;
  let lastInfo = '';

  function render() {
    const { count, diff, latest, partial, pending, unknown } = firmwareStatus(result, fw);
    if (!checking && !checked) status.textContent = '尚未检查';
    else if (pending) status.textContent = '正在核对官网目录…';
    else if (sources.every(key => result[key] === null)) status.textContent = '检查失败，请稍后重试';
    else if (!count) status.textContent = partial ? '已查到的目录没有固件，另一站检查失败' : '两站均未列出该型号固件';
    else if (diff !== null && diff > 0) status.textContent = '发现更高版本 · ' + latest.version;
    else if (partial || unknown || diff === null) status.textContent = '已找到固件，请核对版本';
    else if (diff === 0) status.textContent = '与官网最新版本一致';
    else status.textContent = '当前版本高于已列版本，请勿降级';

    catalog.replaceChildren();
    for (const key of sources) {
      const entries = result[key];
      const state = entries === undefined ? checking ? '检查中…' : '待检查' :
        entries === null ? '检查失败' : entries.length ? entries.length + ' 个固件' : '暂无公开固件';
      const origin = key === 'cn' ? chinaPage(model) : globalPage;
      const row = h('div', { class: 'fw-origin' }, external(names[key] + ' ↗', origin),
        h('span', { class: entries === null ? 'fw-caution' : '' }, state));
      catalog.append(row);
      for (const entry of entries ?? []) {
        catalog.append(h('div', { class: 'fw-download' }, external(entry.name + ' ↗', entry.url)));
      }
    }
    if (checked) catalog.append(h('small', {}, '检查于 ' + checked + (count ? ' · 下载前请核对硬件版本' : '')));
  }

  function reset() {
    checking?.abort();
    checking = undefined;
    checked = '';
    result = {};
    local.replaceChildren(localCheck(model), upgradeGuide(model));
    render();
  }

  function identify() {
    const { connected, info: hardware } = device.getState();
    const recognized = connected ? hardware.modelName?.trim() : '';
    const key = [connected,recognized,hardware.hwVersion,hardware.fwVersion].join('/');
    if (key === lastInfo) return;
    lastInfo = key;
    const valid = recognized === 'DPS-150P' || recognized === 'DPS-150';
    if (valid) model = recognized;
    fw = valid ? hardware.fwVersion : undefined;
    info.textContent = valid ? 'HW ' + (hardware.hwVersion || '—') + '  ·  FW ' + (fw || '—') :
      connected ? '等待识别受支持的设备型号' : '未连接 · 可按型号查询';
    modelField.value = model;
    modelField.disabled = connected;
    reset();
    check.disabled = connected && !valid;
    local.hidden = check.disabled;
  }
  modelField.onchange = () => {
    model = modelField.value as Model;
    reset();
  };
  check.onclick = async () => {
    if (checking) return;
    const controller = checking = new AbortController();
    result = {};
    checked = '';
    check.disabled = modelField.disabled = true;
    render();
    await Promise.all(sources.map(async key => {
      try {
        const data = await checkCatalog(key, model, AbortSignal.any([controller.signal, AbortSignal.timeout(12500)]));
        if (!controller.signal.aborted) result[key] = data;
      } catch {
        if (!controller.signal.aborted) result[key] = null;
      }
      if (!controller.signal.aborted) render();
    }));
    if (controller.signal.aborted) return;
    checked = new Date().toLocaleString('zh-CN', { hour12: false });
    checking = undefined;
    check.disabled = false;
    modelField.disabled = device.isOpen();
    render();
  };
  open.onclick = footer.onclick = () => { identify(); dialog.showModal(); };
  dismiss.onclick = () => dialog.close();
  device.on('display', () => { if (dialog.open) identify(); });
}
