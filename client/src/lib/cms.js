// Разбор CMS-подписи: base64/PEM, вложенный документ, данные сертификата.

/** NCALayer basics возвращает PEM, старый модуль — чистый base64. */
export const normalizeCmsBase64 = (signature) => {
    let clean = String(signature)
        .replace(/-----(BEGIN|END)[^-]*-----/g, "")
        .replace(/\s/g, "");
    while (clean.length % 4 !== 0) clean += "=";
    return clean;
};

export const base64ToBytes = (base64) => {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
};

export const cmsToBlob = (signature) =>
    new Blob([base64ToBytes(normalizeCmsBase64(signature))], {
        type: "application/pkcs7-signature",
    });

// --- Минимальный BER/DER-ридер (в т.ч. неопределённая длина) ---

const readElement = (bytes, offset) => {
    const tag = bytes[offset];
    let pos = offset + 1;
    const first = bytes[pos++];
    if (tag === undefined || first === undefined) throw new Error("BER: конец");

    if (first === 0x80) {
        const children = [];
        while (!(bytes[pos] === 0 && bytes[pos + 1] === 0)) {
            const child = readElement(bytes, pos);
            children.push(child);
            pos = child.end;
        }
        return { tag, children, end: pos + 2 };
    }

    let length = first;
    if (first > 0x80) {
        length = 0;
        for (let i = 0; i < (first & 0x7f); i++) {
            length = length * 256 + bytes[pos++];
        }
    }
    const end = pos + length;
    if (!(end <= bytes.length)) throw new Error("BER: неверная длина");
    return { tag, start: pos, end };
};

const childrenOf = (bytes, element) => {
    if (element.children) return element.children;
    const children = [];
    let pos = element.start;
    while (pos < element.end) {
        const child = readElement(bytes, pos);
        children.push(child);
        pos = child.end;
    }
    return children;
};

const octetParts = (bytes, element) =>
    element.tag & 0x20
        ? childrenOf(bytes, element).flatMap((c) => octetParts(bytes, c))
        : [bytes.subarray(element.start, element.end)];

/** Части документа, вложенного в CMS (SignedData.encapContentInfo.eContent). */
const extractContentParts = (cms) => {
    const contentInfo = childrenOf(cms, readElement(cms, 0));
    const signedData = childrenOf(cms, childrenOf(cms, contentInfo[1])[0]);
    const encapContentInfo = childrenOf(cms, signedData[2]);
    return octetParts(cms, childrenOf(cms, encapContentInfo[1])[0]);
};

/** Проверяет, что внутри CMS лежит именно этот документ (побайтно). */
export const cmsMatchesDocument = (signature, documentBytes) => {
    let parts;
    try {
        parts = extractContentParts(base64ToBytes(normalizeCmsBase64(signature)));
    } catch (error) {
        console.error("Не удалось прочитать вложение CMS:", error);
        return false;
    }
    let offset = 0;
    for (const part of parts) {
        if (offset + part.length > documentBytes.length) return false;
        for (let i = 0; i < part.length; i++) {
            if (part[i] !== documentBytes[offset + i]) return false;
        }
        offset += part.length;
    }
    return offset === documentBytes.length;
};

// Декодирование UTF-8 из Latin-1 строки (результат atob)
const decodeUtf8 = (raw) => {
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(
            Uint8Array.from(raw, (c) => c.charCodeAt(0))
        );
    } catch {
        return raw;
    }
};

/** ФИО и ИИН подписанта из сертификата внутри CMS. */
export const parseCertFromSignature = (signature) => {
    try {
        const binary = atob(normalizeCmsBase64(signature));

        // DER: OID = 06 03 55 04 XX, затем строка: тег + длина + значение.
        // Возвращает ВСЕ найденные значения (в CMS несколько сертификатов).
        const extractAllDerValues = (oidLastByte) => {
            const oidTag = String.fromCharCode(0x06, 0x03, 0x55, 0x04, oidLastByte);
            const results = [];
            let idx = binary.indexOf(oidTag);
            while (idx !== -1) {
                const afterOid = idx + oidTag.length;
                const tag = binary.charCodeAt(afterOid);
                const len = binary.charCodeAt(afterOid + 1);
                if (
                    (tag === 0x0c || tag === 0x13 || tag === 0x16) &&
                    len > 0 &&
                    len < 200
                ) {
                    const raw = binary.substring(afterOid + 2, afterOid + 2 + len);
                    const decoded = tag === 0x0c ? decodeUtf8(raw) : raw;
                    if (decoded && !results.includes(decoded)) results.push(decoded);
                }
                idx = binary.indexOf(oidTag, idx + 1);
            }
            return results;
        };

        // CN=0x03, SURNAME=0x04, SERIALNUMBER=0x05, GIVENNAME=0x2A
        const allCn = extractAllDerValues(0x03);
        const surname = extractAllDerValues(0x04)[0] || "";
        const givenName = extractAllDerValues(0x2a)[0] || "";

        const iinSource =
            extractAllDerValues(0x05).find((sn) => /IIN\d{12}/i.test(sn)) || binary;
        const iin = iinSource.match(/IIN(\d{12})/i)?.[1] || "";

        // CN подписанта содержит "ФАМИЛИЯ ИМЯ", ищем по совпадению с фамилией
        const personCn = surname
            ? allCn.find((cn) => cn.toUpperCase().includes(surname.toUpperCase()))
            : "";

        let name = [surname, givenName].filter(Boolean).join(" ");
        if (personCn) {
            // Добавляем отчество, если оно не входит в CN
            name =
                givenName && !personCn.toUpperCase().includes(givenName.toUpperCase())
                    ? `${personCn} ${givenName}`
                    : personCn;
        }
        return { name, iin };
    } catch (error) {
        console.error("Ошибка парсинга сертификата:", error);
        return { name: "", iin: "" };
    }
};
