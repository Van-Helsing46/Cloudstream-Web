package com.cloudstreamweb.plugins

import org.slf4j.LoggerFactory
import java.io.File
import java.net.Inet6Address
import java.net.InetAddress
import java.time.Instant

/**
 * Brute-force protection for the password login.
 *
 * Per public IP: after [COOLDOWN_AFTER] consecutive failures the IP must wait [COOLDOWN_MS]
 * before trying again; after [BAN_AFTER] failures in total it is banned permanently. Bans are
 * persisted to [banFile] (one IP per line, `#` comments allowed) so they survive restarts;
 * lifting one means deleting its line and restarting.
 *
 * Globally: once [GLOBAL_MAX_FAILURES] failures from public IPs pile up within
 * [GLOBAL_WINDOW_MS], login from any public IP is refused for [GLOBAL_LOCK_MS]. This covers an
 * attacker spreading attempts across many IPs, which the per-IP rule alone does not.
 *
 * Private, loopback and link-local addresses (LAN, VPN clients) are never throttled or banned,
 * so the owner can't lock themselves out from home or over the VPN. This relies on the server
 * seeing the real client address — true when the port is published directly; behind a reverse
 * proxy every request would come from the proxy and need forwarded-header handling first.
 */
class LoginGuard(
    private val banFile: File,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    sealed interface Decision {
        data object Allowed : Decision
        /** Too many recent failures (per IP or globally): retry after [retryAfterSec]. */
        data class Throttled(val retryAfterSec: Long) : Decision
        data object Banned : Decision
    }

    private class IpState(var failures: Int = 0, var lastFailureAt: Long = 0, var cooldownUntil: Long = 0)

    private val log = LoggerFactory.getLogger(javaClass)
    private val states = HashMap<String, IpState>()
    private val banned: MutableSet<String> = loadBans()
    private val globalFailures = ArrayDeque<Long>()
    private var globalLockUntil = 0L

    /** Whether [ip] may attempt a login right now. Checked before the password is evaluated. */
    @Synchronized
    fun check(ip: String): Decision {
        if (isPrivate(ip)) return Decision.Allowed
        if (ip in banned) return Decision.Banned
        val now = clock()
        val state = states[ip]
        if (state != null && now < state.cooldownUntil) return Decision.Throttled(secondsUntil(state.cooldownUntil, now))
        if (now < globalLockUntil) return Decision.Throttled(secondsUntil(globalLockUntil, now))
        return Decision.Allowed
    }

    @Synchronized
    fun recordFailure(ip: String) {
        if (isPrivate(ip)) {
            log.warn("Failed login from private address {} (never throttled)", ip)
            return
        }
        val now = clock()
        val state = states.getOrPut(ip) { IpState() }
        if (state.failures > 0 && now - state.lastFailureAt > RESET_AFTER_MS) state.failures = 0
        state.failures += 1
        state.lastFailureAt = now
        log.warn("Failed login from {} ({} consecutive)", ip, state.failures)

        when {
            state.failures >= BAN_AFTER -> ban(ip, state.failures)
            state.failures == COOLDOWN_AFTER -> state.cooldownUntil = now + COOLDOWN_MS
        }

        globalFailures.addLast(now)
        while (globalFailures.isNotEmpty() && now - globalFailures.first() > GLOBAL_WINDOW_MS) globalFailures.removeFirst()
        if (globalFailures.size >= GLOBAL_MAX_FAILURES && now >= globalLockUntil) {
            globalLockUntil = now + GLOBAL_LOCK_MS
            globalFailures.clear()
            log.warn("Too many failed logins from public addresses: public login locked for {} min", GLOBAL_LOCK_MS / 60_000)
        }
    }

    @Synchronized
    fun recordSuccess(ip: String) {
        states.remove(ip)
    }

    private fun ban(ip: String, failures: Int) {
        states.remove(ip)
        if (!banned.add(ip)) return
        log.warn("Banned {} permanently after {} failed logins (lift: remove it from {} and restart)", ip, failures, banFile.path)
        runCatching {
            banFile.parentFile?.mkdirs()
            banFile.appendText("$ip # banned ${Instant.ofEpochMilli(clock())} after $failures failed logins\n")
        }.onFailure { log.error("Could not persist ban for {}: {}", ip, it.message) }
    }

    private fun loadBans(): MutableSet<String> {
        if (!banFile.isFile) return mutableSetOf()
        val ips = banFile.readLines()
            .map { it.substringBefore('#').trim() }
            .filter { it.isNotEmpty() }
            .toMutableSet()
        if (ips.isNotEmpty()) log.info("Loaded {} banned IP(s) from {}", ips.size, banFile.path)
        return ips
    }

    private fun secondsUntil(until: Long, now: Long) = maxOf(1, (until - now + 999) / 1000)

    companion object {
        const val COOLDOWN_AFTER = 3
        const val COOLDOWN_MS = 30_000L
        const val BAN_AFTER = 6
        /**
         * A streak of failures is forgotten after this long without new ones: long enough that
         * a slow attacker can't keep resetting it, short enough to forgive typos days apart.
         */
        const val RESET_AFTER_MS = 24 * 60 * 60_000L
        const val GLOBAL_MAX_FAILURES = 20
        const val GLOBAL_WINDOW_MS = 60 * 60_000L
        const val GLOBAL_LOCK_MS = 60 * 60_000L

        /** LAN, VPN, loopback and link-local addresses. [ip] is always a literal, so no DNS lookup. */
        fun isPrivate(ip: String): Boolean {
            val addr = runCatching { InetAddress.getByName(ip) }.getOrNull() ?: return false
            if (addr.isLoopbackAddress || addr.isSiteLocalAddress || addr.isLinkLocalAddress || addr.isAnyLocalAddress) return true
            // IPv6 unique local addresses (fc00::/7) aren't covered by isSiteLocalAddress.
            return addr is Inet6Address && (addr.address[0].toInt() and 0xFE) == 0xFC
        }
    }
}
