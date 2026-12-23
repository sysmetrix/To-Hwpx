/* ===================================================================
 * [core/xml-lite.js] 의존성 없는 XML 파서 (Node용)
 * ===================================================================
 * CLI·MCP·스킬이 npm 설치 없이 돌아가도록 둔 작은 파서다. HWPX 검증과 되읽기에
 * 필요한 것만 한다: 태그 짝·속성·엔티티를 엄격히 보고, 어긋나면 예외를 던진다.
 * DTD는 받지 않는다(엔티티 확장 공격을 막는다). 브라우저는 DOMParser를 쓴다.
 * 결과가 @xmldom/xmldom과 같은지는 test:agents가 대조한다.
 * ===================================================================*/

const NAME = '[A-Za-z_\\u00C0-\\uFFFD][\\w.\\-\\u00B7-\\uFFFD]*(?::[A-Za-z_\\u00C0-\\uFFFD][\\w.\\-\\u00B7-\\uFFFD]*)?';
const TOKEN = new RegExp(`<!--[\\s\\S]*?-->|<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|<\\?[\\s\\S]*?\\?>|<(/?)(${NAME})((?:\\s+${NAME}\\s*=\\s*(?:"[^"<]*"|'[^'<]*'))*)\\s*(/?)>|[^<]+`, 'y');
const ATTR = new RegExp(`(${NAME})\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'g');
const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
// XML 1.0이 금지하는 글자
const ILLEGAL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/;

function unescapeXml(text) {
    if (!text.includes('&')) return text;
    return text.replace(/&(?:#(\d+)|#x([\dA-Fa-f]+)|([A-Za-z]+));|&/g, (whole, dec, hex, name) => {
        if (name && Object.hasOwn(ENTITIES, name)) return ENTITIES[name];
        const code = dec ? Number(dec) : hex ? parseInt(hex, 16) : 0;
        if (code > 0 && code <= 0x10FFFF) return String.fromCodePoint(code);
        throw new Error(`XML 오류: 알 수 없는 엔티티 ${whole}`);
    });
}

class XmlNode {
    constructor(nodeType, nodeName, nodeValue = null) {
        this.nodeType = nodeType;
        this.nodeName = nodeName;
        this.localName = nodeName.replace(/^.*:/, '');
        this.nodeValue = nodeValue;
        this.parentNode = null;
        this.childNodes = [];
        this.attributes = null;
    }
    getAttribute(name) { return this.attributes?.get(name) ?? null; }
    get textContent() {
        return this.nodeType === 3 || this.nodeType === 4 ? this.nodeValue : this.childNodes.map(child => child.textContent).join('');
    }
    append(child) { child.parentNode = this; this.childNodes.push(child); return child; }
}

/** @returns {XmlNode} 문서 노드. 문법이 어긋나면 예외. */
export function parseXml(source) {
    const xml = String(source).replace(/^\uFEFF/, '');
    const doc = new XmlNode(9, '#document');
    let current = doc;
    TOKEN.lastIndex = 0;
    while (TOKEN.lastIndex < xml.length) {
        const at = TOKEN.lastIndex;
        const m = TOKEN.exec(xml);
        if (!m) throw new Error(`XML 오류: ${at}번째 글자 — ${xml.slice(at, at + 40)}`);
        const [token, cdata, close, name, attrs, selfClosed] = m;
        if (name && close) {
            if (current.nodeName !== name || attrs || selfClosed) throw new Error(`XML 오류: </${name}>의 짝이 맞지 않습니다`);
            current = current.parentNode;
        } else if (name) {
            if (current === doc && doc.documentElement) throw new Error('XML 오류: 최상위 요소가 둘입니다');
            const el = current.append(new XmlNode(1, name));
            if (current === doc) doc.documentElement = el;
            el.attributes = new Map();
            for (const [, key, double, single] of attrs.matchAll(ATTR)) {
                if (el.attributes.has(key)) throw new Error(`XML 오류: ${key} 속성이 겹칩니다`);
                el.attributes.set(key, unescapeXml(double ?? single));
            }
            if (!selfClosed) current = el;
        } else if (token[0] !== '<' || cdata !== undefined) {
            if (ILLEGAL.test(token)) throw new Error('XML 오류: 쓸 수 없는 제어문자가 있습니다');
            if (current === doc) {
                if (cdata !== undefined || token.trim()) throw new Error('XML 오류: 최상위 요소 밖에 글자가 있습니다');
            } else current.append(cdata !== undefined ? new XmlNode(4, '#cdata-section', cdata) : new XmlNode(3, '#text', unescapeXml(token)));
        }
    }
    if (current !== doc || !doc.documentElement) throw new Error('XML 오류: 닫히지 않은 태그가 있습니다');
    return doc;
}
