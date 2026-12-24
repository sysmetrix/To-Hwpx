/* ===================================================================
 * [core/node-dom.js] 파서가 쓰는 만큼만 갖춘 Node용 DOM
 * ===================================================================
 * parsers.js·docx-audit.js를 복제하지 않고 Node에서 그대로 돌리기 위한 어댑터다.
 * XML은 xml-lite.js, HTML은 브라우저와 같은 규격(WHATWG)의 parse5로 읽는다.
 * 없는 기능을 부르면 조용히 넘어가지 않고 예외가 난다.
 * 웹앱과 같은 결과인지는 test:core가 대조한다. 포맷 지식은 여기에 두지 않는다.
 * ===================================================================*/

import { createRequire } from 'node:module';
import { parseXml } from './xml-lite.js';

// 묶음 스크립트가 require('…')를 따라가 vendor 파일을 모은다.
const require = createRequire(import.meta.url);
const XMLNS = 'http://www.w3.org/2000/xmlns/';
const escapeXml = (text, attr) => String(text).replace(attr ? /[&<>"]/g : /[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

class DomNode {
    constructor(nodeType, nodeName, nodeValue = null) {
        this.nodeType = nodeType;
        this.nodeName = nodeName;
        this.nodeValue = nodeValue;
        this.parentNode = null;
        this.childNodes = [];
    }
    get textContent() {
        if (this.nodeType !== 1 && this.nodeType !== 9) return this.nodeValue;
        let out = '';
        const walk = node => { for (const child of node.childNodes) if (child.nodeType === 1) walk(child); else if (child.nodeType !== 8) out += child.nodeValue; };
        walk(this);
        return out;
    }
    get children() { return this.childNodes.filter(node => node.nodeType === 1); }
    remove() {
        if (!this.parentNode) return;
        this.parentNode.childNodes = this.parentNode.childNodes.filter(node => node !== this);
        this.parentNode = null;
    }
    get nextSibling() {
        const siblings = this.parentNode?.childNodes || [];
        return siblings[siblings.indexOf(this) + 1] || null;
    }
    insertBefore(node, reference) {
        if (!reference) return this.appendChild(node);
        node.remove();
        node.parentNode = this;
        this.childNodes.splice(this.childNodes.indexOf(reference), 0, node);
        return node;
    }
    appendChild(node) {
        node.remove();
        node.parentNode = this;
        this.childNodes.push(node);
        return node;
    }
    #find(test) {
        const out = [];
        const walk = node => { for (const child of node.childNodes) if (child.nodeType === 1) { if (test(child)) out.push(child); walk(child); } };
        walk(this);
        return out;
    }
    getElementsByTagName(name) { return this.#find(el => name === '*' || el.qualifiedName === name); }
    getElementsByTagNameNS(ns, name) { return this.#find(el => (ns === '*' || el.namespaceURI === ns) && (name === '*' || el.localName === name)); }
    querySelectorAll(selector) {
        const tests = parseSelector(selector);
        return this.#find(el => tests.some(({ direct, name }) => el.localName === name && (!direct || el.parentNode === this)));
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

/** 파서가 쓰는 모양만 받는다: 태그 이름의 쉼표 목록과 `:scope > 태그`. */
function parseSelector(selector) {
    return selector.split(',').map(part => {
        const m = /^(:scope\s*>\s*)?([a-z][a-z\d]*)$/i.exec(part.trim());
        if (!m) throw new Error(`node-dom이 모르는 선택자: ${selector}`);
        return { direct: !!m[1], name: m[2] };
    });
}

class DomElement extends DomNode {
    constructor(qualifiedName, namespaceURI, html = false) {
        super(1, html ? qualifiedName.toUpperCase() : qualifiedName);
        this.qualifiedName = qualifiedName;
        this.tagName = this.nodeName;
        this.localName = qualifiedName.replace(/^.*:/, '');
        this.namespaceURI = namespaceURI;
        this.html = html;
        this.attributes = [];
    }
    getAttribute(name) { return this.attributes.find(attr => attr.name === name)?.value ?? null; }
    getAttributeNS(ns, name) { return this.attributes.find(attr => attr.localName === name && attr.namespaceURI === ns)?.value ?? null; }
    removeAttributeNode(attr) { this.attributes = this.attributes.filter(item => item !== attr); return attr; }
    matches(selector) { return parseSelector(selector).some(({ direct, name }) => !direct && this.localName === name); }
    closest(selector) {
        for (let node = this; node?.nodeType === 1; node = node.parentNode) if (node.matches(selector)) return node;
        return null;
    }
    cloneNode(deep = false) {
        const copy = new DomElement(this.qualifiedName, this.namespaceURI, this.html);
        copy.attributes = this.attributes.map(attr => ({ ...attr }));
        if (deep) for (const child of this.childNodes) copy.appendChild(child.nodeType === 1 ? child.cloneNode(true) : new DomNode(child.nodeType, child.nodeName, child.nodeValue));
        return copy;
    }
}

class DomDocument extends DomNode {
    constructor() { super(9, '#document'); }
    get documentElement() { return this.children[0] || null; }
    get body() { return this.documentElement?.children.find(el => el.localName === 'body') || null; }
}

function attribute(name, value, namespaceURI) {
    return { name, localName: name.replace(/^.*:/, ''), namespaceURI, value };
}

function xmlDocument(source) {
    const doc = new DomDocument();
    const copy = (from, to, scope) => {
        for (const child of from.childNodes) {
            if (child.nodeType !== 1) { to.appendChild(new DomNode(child.nodeType, child.nodeName, child.nodeValue)); continue; }
            let inner = scope;
            for (const [name, value] of child.attributes) {
                if (name === 'xmlns' || name.startsWith('xmlns:')) inner = { ...inner, [name.slice(6)]: value };
            }
            const lookup = (name, fallback) => {
                const prefix = name.includes(':') ? name.slice(0, name.indexOf(':')) : null;
                if (prefix === null) return fallback;
                if (!Object.hasOwn(inner, prefix)) throw new Error(`XML 오류: 선언되지 않은 접두어 ${prefix}`);
                return inner[prefix];
            };
            const el = new DomElement(child.nodeName, lookup(child.nodeName, inner[''] || null));
            for (const [name, value] of child.attributes) {
                el.attributes.push(attribute(name, value, name === 'xmlns' || name.startsWith('xmlns:') ? XMLNS : lookup(name, null)));
            }
            to.appendChild(el);
            copy(child, el, inner);
        }
    };
    copy(parseXml(source), doc, { xml: 'http://www.w3.org/XML/1998/namespace' });
    return doc;
}

let parse5 = null;
function htmlDocument(source) {
    parse5 ||= require('../vendor/parse5-8.1.1.min.js');
    const doc = new DomDocument();
    // 재귀 대신 목록으로 옮긴다. 깊게 겹친 HTML에서 스택이 넘치지 않게 한다.
    const queue = [[parse5.parse(source, { scriptingEnabled: false }), doc]];
    while (queue.length) {
        const [from, to] = queue.pop();
        for (const child of from.childNodes) {
            if (child.nodeName === '#text') to.appendChild(new DomNode(3, '#text', child.value));
            else if (child.nodeName === '#comment') to.appendChild(new DomNode(8, '#comment', child.data));
            else if (child.tagName) {
                const el = new DomElement(child.tagName, child.namespaceURI, child.namespaceURI === 'http://www.w3.org/1999/xhtml');
                el.attributes = child.attrs.map(attr => attribute(attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name, attr.value, attr.namespace || null));
                to.appendChild(el);
                queue.push([child, el]);
            }
        }
    }
    return doc;
}

export class NodeDOMParser {
    parseFromString(source, type) {
        if (type === 'text/html') return htmlDocument(String(source));
        // 브라우저처럼 예외 대신 parsererror 문서를 돌려준다.
        try { return xmlDocument(source); }
        catch (error) {
            const doc = new DomDocument();
            const el = doc.appendChild(new DomElement('parsererror', null));
            el.appendChild(new DomNode(3, '#text', error.message));
            return doc;
        }
    }
}

export class NodeXMLSerializer {
    serializeToString(root) {
        const write = node => {
            if (node.nodeType === 3) return escapeXml(node.nodeValue);
            if (node.nodeType === 4) return `<![CDATA[${node.nodeValue}]]>`;
            if (node.nodeType !== 1) return node.childNodes.map(write).join('');
            const attrs = node.attributes.map(attr => ` ${attr.name}="${escapeXml(attr.value, true)}"`).join('');
            const inner = node.childNodes.map(write).join('');
            return inner ? `<${node.qualifiedName}${attrs}>${inner}</${node.qualifiedName}>` : `<${node.qualifiedName}${attrs}/>`;
        };
        return write(root);
    }
}
