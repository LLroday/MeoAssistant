'use strict';

// https://fetch.spec.whatwg.org/#port-blocking
// Windows can allocate a port that fetch will reject before sending HTTP.
// Rebind only a port chosen by the OS, before publishing a runtime session.
const blocked = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87,
  95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143,
  161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556,
  563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190,
  5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

async function listenHttp(server, host, port = 0) {
  for (let attempt = 0; attempt < 8; attempt++) {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    const actual = server.address()?.port;
    if (Number(port) !== 0 || (actual && !blocked.has(actual))) return actual;
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
  throw new Error('无法分配可由浏览器访问的临时 HTTP 端口');
}

module.exports = { listenHttp };
