/** Чистые правила доступа к документу и его файлам. */

const asArray = (value: any): any[] => (Array.isArray(value) ? value : []);

const fileKey = (file: any) => (file?.hash ? `${file.hash}${file.ext || ""}` : "");

/** Ключ объекта в хранилище по сохранённому URL файла CMS. */
const keyFromUrl = (url: any): string => {
    const value = String(url || "");
    if (/^https?:\/\//i.test(value)) {
        try {
            // Первый сегмент пути — имя бакета.
            return new URL(value).pathname.split("/").filter(Boolean).slice(1).join("/");
        } catch {
            return "";
        }
    }
    return value.replace(/^\/uploads\//, "");
};

/** Ключи файлов, которые действительно относятся к документу. */
export const getDocumentFileKeys = (document: any): Set<string> =>
    new Set(
        [
            fileKey(document?.originalFile),
            fileKey(document?.currentFile),
            ...asArray(document?.signatureHistory).map((entry) =>
                keyFromUrl(entry?.cmsFileUrl)
            ),
        ].filter(Boolean)
    );

/**
 * Почему автор не может удалить документ сам; null — может.
 * Подписанный документ — юридически значимая запись, её удаляет только
 * администратор.
 */
export const getDeleteRestriction = (document: any): string | null => {
    if (document?.archivedAt) {
        return "Документ в архиве: удалить его может только администратор";
    }
    if (document?.status === "completed") {
        return "Подписанный документ может удалить только администратор";
    }
    const signedByOthers = asArray(document?.signatureHistory).some(
        (entry) =>
            entry?.signedAt &&
            entry?.userId &&
            Number(entry.userId) !== Number(document?.creator?.id)
    );
    return signedByOthers
        ? "Документ уже подписали другие участники: удалить его может только администратор"
        : null;
};

/** Сейчас ли очередь этого пользователя подписывать документ. */
export const isSignerTurn = (document: any, userId: any): boolean => {
    if (!["pending", "in_progress"].includes(document?.status)) return false;
    const signers = asArray(document?.signers);
    const index = signers.findIndex((s) => Number(s?.userId) === Number(userId));
    if (index === -1 || signers[index].status !== "pending") return false;
    return (
        !document.signatureSequential ||
        signers.slice(0, index).every((s) => s?.status === "signed")
    );
};

/** Не изменился ли документ между чтением и записью. */
export const isSameWorkflowState = (before: any, after: any): boolean => {
    const snapshot = (document: any) =>
        JSON.stringify([
            document?.status,
            document?.currentFile?.id ?? null,
            document?.archivedAt ?? null,
            asArray(document?.signers),
            asArray(document?.signatureHistory),
        ]);
    return Boolean(after) && snapshot(before) === snapshot(after);
};
