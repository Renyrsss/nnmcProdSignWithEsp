/**
 * IP клиента с учётом обратного прокси.
 *
 * Каждый прокси дописывает адрес в конец X-Forwarded-For, поэтому берём
 * адрес, записанный нашим прокси, а не первый в списке.
 *
 * TRUSTED_PROXY_HOPS — сколько прокси стоит перед сервером (по умолчанию 1).
 * Если сервер доступен напрямую, нужно указать 0.
 */
const getTrustedHops = () => {
    const parsed = Number.parseInt(process.env.TRUSTED_PROXY_HOPS ?? "", 10);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : 1;
};

export const getRequestIp = (ctx: any): string => {
    const direct = String(
        ctx.req?.socket?.remoteAddress || ctx.request?.ip || ""
    ).trim();
    const hops = getTrustedHops();
    if (hops === 0) return direct;

    const forwarded = String(ctx.request?.headers?.["x-forwarded-for"] || "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
    return forwarded[forwarded.length - hops] || direct;
};
