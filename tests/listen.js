'use strict';

/**
 * 테스트 서버를 빈 포트에 연다. OS가 주는 임의 포트(listen 0)에는 브라우저가 접속을 막는
 * 번호(예: 1723, 6000, 6667)가 섞여 있어 가끔 ERR_UNSAFE_PORT로 실패한다. 금지 번호는 모두
 * 10080 이하이므로 20000~49999에서 고르고, 이미 쓰는 번호면 다시 고른다.
 */
async function listenOnSafePort(server) {
    for (let attempt = 0; attempt < 50; attempt++) {
        const port = 20000 + Math.floor(Math.random() * 30000);
        const opened = await new Promise((resolve, reject) => {
            const onError = error => {
                if (error.code === 'EADDRINUSE' || error.code === 'EACCES') resolve(false);
                else reject(error);
            };
            server.once('error', onError);
            server.listen(port, '127.0.0.1', () => { server.off('error', onError); resolve(true); });
        });
        if (opened) return port;
    }
    throw new Error('사용할 수 있는 테스트 포트를 찾지 못했습니다.');
}

module.exports = { listenOnSafePort };
