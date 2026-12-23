const DAY_MS = 24 * 60 * 60 * 1000;

/** Истёк ли пароль по сроку ротации. Без срока или даты смены — не истёк. */
export const isPasswordExpired = (
    user: any,
    rotateDays: any,
    now = Date.now()
): boolean => {
    const days = Number(rotateDays);
    if (!Number.isFinite(days) || days <= 0 || !user?.passwordChangedAt) {
        return false;
    }
    return now - new Date(user.passwordChangedAt).getTime() >= days * DAY_MS;
};

/** Маршруты, доступные с истёкшим паролем: свой профиль и смена пароля. */
export const isAllowedWithExpiredPassword = (path: string): boolean =>
    path === "/api/admin/me" ||
    path === "/api/security/heartbeat" ||
    path === "/api/profile" ||
    path.startsWith("/api/profile/");
