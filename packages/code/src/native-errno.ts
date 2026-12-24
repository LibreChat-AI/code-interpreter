// Above every errno macOS and Linux define.
const ERRNO_LIMIT = 0x100;
const ATTEMPTS = 5;

/**
 * Runs a native call and returns its result with the errno it left, or 0 on success.
 * On macOS, Bun's garbage collector can overwrite errno before JavaScript reads it,
 * leaving a value no system call returns. A failed call changed nothing, so repeat it.
 */
export function callWithErrno<T>(
    call: () => T,
    failed: (result: T) => boolean,
    errno: () => number,
): { result: T; errno: number } {
    for (let attempt = 1; ; attempt += 1) {
        const result = call();
        if (!failed(result)) return { result, errno: 0 };
        const code = errno();
        if (code < ERRNO_LIMIT || attempt === ATTEMPTS) return { result, errno: code };
    }
}
