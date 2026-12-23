/**
 * Правила изменения документа участниками процесса.
 *
 * Из запроса берётся только намерение пользователя и id загруженных файлов,
 * а новое состояние документа вычисляется здесь.
 */

export class WorkflowError extends Error {
    status: 400 | 403 | 409;

    constructor(status: 400 | 403 | 409, message: string) {
        super(message);
        this.name = "WorkflowError";
        this.status = status;
    }
}

export type WorkflowAction = "sign" | "reject" | "recall" | "resend" | "cancel";

type Actor = {
    id: number;
    username?: string;
    fullName?: string;
    email?: string;
};

export type WorkflowResult = {
    action: WorkflowAction;
    data: Record<string, any>;
    /** Новая запись о подписи: её файл CMS должен проверить контроллер. */
    signature: Record<string, any> | null;
};

const ACTIVE = new Set(["pending", "in_progress"]);
const TERMINAL = new Set(["completed", "cancelled"]);

const sameId = (a: any, b: any) => Number(a) === Number(b);
const asArray = (value: any): any[] => (Array.isArray(value) ? value : []);
const text = (value: any, max: number) =>
    String(value ?? "").trim().slice(0, max);
const nameOf = (actor: Actor) => actor.fullName || actor.username || "";

export const toFileId = (value: any): number | null => {
    const id = Number(value);
    return Number.isInteger(id) && id > 0 ? id : null;
};

const requireFileId = (value: any, label: string) => {
    const id = toFileId(value);
    if (!id) throw new WorkflowError(400, `Не передан файл: ${label}`);
    return id;
};

const buildSignature = (
    entry: any,
    actor: Actor,
    documentType: any,
    defaultRole: string,
    now: string
) => {
    const signatureType =
        documentType === "eds" || entry?.signatureType === "eds"
            ? "eds"
            : "simple";
    if (signatureType === "eds" && !entry?.cmsFileUrl) {
        throw new WorkflowError(400, "Для этого документа требуется подпись ЭЦП");
    }
    return {
        userId: actor.id,
        userName: nameOf(actor),
        role: text(entry?.role, 200) || defaultRole,
        signedAt: now,
        signatureType,
        cmsFileUrl: signatureType === "eds" ? String(entry.cmsFileUrl) : null,
        cmsFileName:
            signatureType === "eds" ? text(entry.cmsFileName, 255) || null : null,
        iin: null,
    };
};

/** Номер документа. Его задаёт клиент, чтобы он попал в штамп автора. */
export const toDocumentUid = (value: any): string | null => {
    const uid = String(value ?? "").trim().toUpperCase();
    return /^[0-9A-F]{10}$/.test(uid) ? uid : null;
};

const statusBySigners = (signers: any[]) =>
    signers.length > 0 && signers.every((signer) => signer.status === "signed")
        ? "completed"
        : "in_progress";

export const resolveDocumentUpdate = (
    document: any,
    actor: Actor,
    request: any,
    now = new Date().toISOString()
): WorkflowResult => {
    const signers = asArray(document.signers);
    const history = asArray(document.signatureHistory);
    const lastEntry = asArray(request?.signatureHistory).slice(-1)[0];
    const isCreator = sameId(document.creator?.id, actor.id);

    const requireCreator = () => {
        if (!isCreator) {
            throw new WorkflowError(403, "Это действие доступно только автору документа");
        }
    };
    const requireMyTurn = () => {
        const index = signers.findIndex((s) => sameId(s?.userId, actor.id));
        if (index === -1) {
            throw new WorkflowError(403, "Вы не являетесь подписантом этого документа");
        }
        if (signers[index].status !== "pending") {
            throw new WorkflowError(409, "Вы уже обработали этот документ");
        }
        if (
            document.signatureSequential &&
            !signers.slice(0, index).every((s) => s?.status === "signed")
        ) {
            throw new WorkflowError(403, "Сначала должны подписать предыдущие подписанты");
        }
        return index;
    };
    const requireActive = () => {
        if (!ACTIVE.has(document.status)) {
            throw new WorkflowError(409, "Документ уже не ожидает подписания");
        }
    };

    if (request?.status === "cancelled") {
        requireCreator();
        if (TERMINAL.has(document.status)) {
            throw new WorkflowError(409, "Документ уже завершён или отменён");
        }
        return { action: "cancel", data: { status: "cancelled" }, signature: null };
    }

    if (document.status === "revision" && request?.currentFile) {
        requireCreator();
        const currentFile = requireFileId(request.currentFile, "подписанный PDF");
        const originalFile = requireFileId(request.originalFile, "исходный PDF");
        const signature = buildSignature(
            lastEntry,
            actor,
            document.signatureType,
            "Создатель",
            now
        );
        const reset = signers.map((signer) => ({
            ...signer,
            status: "pending",
            signedAt: null,
            role: null,
        }));
        const route = reset.some((signer) => sameId(signer.userId, actor.id))
            ? reset
            : [
                  {
                      userId: actor.id,
                      userName: nameOf(actor),
                      userEmail: actor.email,
                  },
                  ...reset,
              ];
        const nextSigners = route.map((signer, index) => ({
            ...signer,
            order: index + 1,
            // Автор подписывает новую версию в момент отправки.
            ...(sameId(signer.userId, actor.id)
                ? { status: "signed", signedAt: now, role: signature.role }
                : {}),
        }));
        return {
            action: "resend",
            data: {
                status: statusBySigners(nextSigners),
                originalFile,
                currentFile,
                signers: nextSigners,
                signatureHistory: [
                    ...history,
                    {
                        type: "resend",
                        userId: actor.id,
                        userName: nameOf(actor),
                        date: now,
                    },
                    signature,
                ],
            },
            signature,
        };
    }

    if (request?.status === "revision") {
        requireActive();
        const isRejection = lastEntry?.type === "rejection";
        const entry = {
            type: isRejection ? "rejection" : "recall",
            userId: actor.id,
            userName: nameOf(actor),
            comment: text(lastEntry?.comment, 2000) || null,
            date: now,
        };
        if (!isRejection) {
            requireCreator();
            return {
                action: "recall",
                data: { status: "revision", signatureHistory: [...history, entry] },
                signature: null,
            };
        }
        const index = requireMyTurn();
        return {
            action: "reject",
            data: {
                status: "revision",
                signers: signers.map((signer, i) =>
                    i === index ? { ...signer, status: "rejected" } : signer
                ),
                signatureHistory: [...history, entry],
            },
            signature: null,
        };
    }

    if (request?.currentFile && lastEntry) {
        requireActive();
        const index = requireMyTurn();
        const currentFile = requireFileId(request.currentFile, "подписанный PDF");
        const signature = buildSignature(
            lastEntry,
            actor,
            document.signatureType,
            "Подписант",
            now
        );
        const nextSigners = signers.map((signer, i) =>
            i === index
                ? { ...signer, status: "signed", role: signature.role, signedAt: now }
                : signer
        );
        return {
            action: "sign",
            data: {
                currentFile,
                signers: nextSigners,
                signatureHistory: [...history, signature],
                status: statusBySigners(nextSigners),
            },
            signature,
        };
    }

    throw new WorkflowError(403, "Такое изменение документа недоступно");
};

/** Новый документ: все подписанты ожидают, подписать может только сам автор. */
export const buildDocumentForCreate = (
    request: any,
    actor: Actor,
    now = new Date().toISOString()
) => {
    const originalFile = requireFileId(request?.originalFile, "исходный PDF");
    const currentFile = requireFileId(request?.currentFile, "подписанный PDF");
    const lastEntry = asArray(request?.signatureHistory).slice(-1)[0];
    const signature = lastEntry
        ? buildSignature(lastEntry, actor, request?.signatureType, "Создатель", now)
        : null;

    const seen = new Set<number>();
    const signers = asArray(request?.signers).map((signer, index) => {
        const userId = Number(signer?.userId);
        if (!Number.isInteger(userId) || userId <= 0 || seen.has(userId)) {
            throw new WorkflowError(400, "Список подписантов содержит некорректные данные");
        }
        seen.add(userId);
        return {
            userId,
            userName: text(signer.userName, 255),
            userEmail: text(signer.userEmail, 255),
            order: index + 1,
            role: "",
            status: "pending",
        };
    });
    if (signers.length === 0) {
        throw new WorkflowError(400, "Выберите хотя бы одного подписанта");
    }

    const uid = toDocumentUid(request?.uid);

    return {
        data: {
            ...(uid ? { uid } : {}),
            title: request.title,
            documentType: request.documentType,
            subdivision: request.subdivision,
            signingDeadlineAt: request.signingDeadlineAt,
            signatureType: request.signatureType,
            signatureSequential: Boolean(request.signatureSequential),
            originalFile,
            currentFile,
            signers,
            assigned_users: signers.map((signer) => signer.userId),
            signatureHistory: signature ? [signature] : [],
            status: "in_progress",
            creator: actor.id,
        },
        signature,
    };
};
