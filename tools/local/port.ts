import { SerialPort } from 'serialport';
import { spawnSync } from 'node:child_process';

/** Node serialport reports macOS dial-in paths. Prefer the corresponding callout. */
export async function findPort(requested?: string) {
  const callout = (path: string) => path.replace(/^\/dev\/tty\./, '/dev/cu.');
  const matching = (await SerialPort.list()).filter(p =>
    p.vendorId?.toLowerCase() === '2e3c' && p.productId?.toLowerCase() === '5740' &&
    (!requested || callout(requested) === callout(p.path)));
  if (!matching.length) throw Error('没有找到匹配的 2e3c:5740 串口，请检查 USB 数据线或使用 Web Serial 手动选择设备');
  if (matching.length !== 1) throw Error('检测到多个匹配的串口，请用 DPS_PORT 指定其中一台');
  const port = callout(matching[0].path);
  if (process.platform === 'darwin') {
    const paths = [port, port.replace('/dev/cu.', '/dev/tty.')];
    // lsof can return 1 even when one of the two aliases is busy.
    const owners = spawnSync('/usr/sbin/lsof', ['-n', '-t', ...paths], { encoding: 'utf8', timeout: 5000 });
    if (owners.error || owners.stderr.trim() || ![0, 1].includes(owners.status ?? -1)) throw Error('无法确认串口是否空闲');
    if (owners.stdout.trim()) throw Error('串口正被占用，请先在其他上位机或 Chrome 中断开连接');
  }
  return port;
}
