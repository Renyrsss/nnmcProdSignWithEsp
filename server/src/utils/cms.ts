/**
 * Чтение CMS-подписи: вложенный документ и ИИН из сертификата.
 *
 * ВАЖНО: здесь НЕ проверяется криптографическая подлинность (ГОСТ 34.10-2015
 * стандартный crypto не поддерживает). Проверяется, что CMS относится именно
 * к этому документу.
 */

type Element = { tag: number; start?: number; end: number; children?: Element[] };

const MAX_DEPTH = 32;

const readElement = (bytes: Buffer, offset: number, depth = 0): Element => {
    if (depth > MAX_DEPTH) throw new Error("BER: слишком глубокая вложенность");
    const tag = bytes[offset];
    let pos = offset + 1;
    const first = bytes[pos++];
    if (tag === undefined || first === undefined) throw new Error("BER: конец");

    if (first === 0x80) {
        const children: Element[] = [];
        while (!(bytes[pos] === 0 && bytes[pos + 1] === 0)) {
            const child = readElement(bytes, pos, depth + 1);
            children.push(child);
            pos = child.end;
        }
        return { tag, children, end: pos + 2 };
    }

    let length = first;
    if (first > 0x80) {
        length = 0;
        for (let i = 0; i < (first & 0x7f); i++) length = length * 256 + bytes[pos++];
    }
    const end = pos + length;
    if (!(end <= bytes.length)) throw new Error("BER: неверная длина");
    return { tag, start: pos, end };
};

const childrenOf = (bytes: Buffer, element: Element, depth = 0): Element[] => {
    if (element.children) return element.children;
    const children: Element[] = [];
    let pos = element.start!;
    while (pos < element.end) {
        const child = readElement(bytes, pos, depth);
        children.push(child);
        pos = child.end;
    }
    return children;
};

const octetParts = (bytes: Buffer, element: Element, depth = 0): Buffer[] => {
    if (depth > MAX_DEPTH) throw new Error("BER: слишком глубокая вложенность");
    if (!(element.tag & 0x20)) return [bytes.subarray(element.start!, element.end)];
    const parts: Buffer[] = [];
    for (const child of childrenOf(bytes, element)) {
        for (const part of octetParts(bytes, child, depth + 1)) parts.push(part);
    }
    return parts;
};

/** Совпадает ли документ, вложенный в CMS, с указанным файлом (побайтно). */
export const cmsMatchesDocument = (cms: Buffer, document: Buffer): boolean => {
    try {
        const contentInfo = childrenOf(cms, readElement(cms, 0));
        const signedData = childrenOf(cms, childrenOf(cms, contentInfo[1])[0]);
        const encapContentInfo = childrenOf(cms, signedData[2]);
        // SignedData без подписей (signerInfos — последний SET) не принимаем.
        const signerInfos = signedData[signedData.length - 1];
        if (signerInfos.tag !== 0x31 || !childrenOf(cms, signerInfos).length) {
            return false;
        }
        const parts = octetParts(cms, childrenOf(cms, encapContentInfo[1])[0]);

        let offset = 0;
        for (const part of parts) {
            if (!part.equals(document.subarray(offset, offset + part.length))) {
                return false;
            }
            offset += part.length;
        }
        return offset === document.length;
    } catch {
        return false;
    }
};

/** ИИН из SERIALNUMBER сертификата (OID 2.5.4.5, значение "IIN############"). */
export const extractIin = (cms: Buffer): string | null => {
    const oid = Buffer.from([0x06, 0x03, 0x55, 0x04, 0x05]);
    let index = cms.indexOf(oid);
    while (index !== -1) {
        const start = index + oid.length + 2;
        const match = /^IIN(\d{12})$/.exec(
            cms.toString("latin1", start, start + 15)
        );
        if (match) return match[1];
        index = cms.indexOf(oid, index + 1);
    }
    return null;
};
