package com.cloudstreamweb.plugins

import com.cloudstreamweb.plugins.LoginGuard.Decision
import java.io.File
import java.nio.file.Files
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue

class LoginGuardTest {
    private val dir: File = Files.createTempDirectory("login-guard").toFile()
    private val banFile = File(dir, "security/banned-ips.txt")
    private var now = 1_000_000L
    private fun guard() = LoginGuard(banFile) { now }

    @AfterTest
    fun cleanup() {
        dir.deleteRecursively()
    }

    private fun LoginGuard.fail(ip: String, times: Int) = repeat(times) { recordFailure(ip) }

    @Test
    fun `cooldown after three failures, then permanent ban after three more`() {
        val g = guard()
        val ip = "203.0.113.7"
        g.fail(ip, 2)
        assertEquals(Decision.Allowed, g.check(ip))
        g.fail(ip, 1)
        assertIs<Decision.Throttled>(g.check(ip))

        now += LoginGuard.COOLDOWN_MS
        assertEquals(Decision.Allowed, g.check(ip))
        g.fail(ip, 3)
        assertEquals(Decision.Banned, g.check(ip))
        assertTrue(banFile.readText().startsWith(ip))
    }

    @Test
    fun `bans survive a restart`() {
        guard().apply { fail("198.51.100.9", 3); now += LoginGuard.COOLDOWN_MS; fail("198.51.100.9", 3) }
        assertEquals(Decision.Banned, guard().check("198.51.100.9"))
    }

    @Test
    fun `success resets the streak`() {
        val g = guard()
        g.fail("203.0.113.8", 2)
        g.recordSuccess("203.0.113.8")
        g.fail("203.0.113.8", 2)
        assertEquals(Decision.Allowed, g.check("203.0.113.8"))
    }

    @Test
    fun `private addresses are never throttled or banned`() {
        val g = guard()
        for (ip in listOf("192.168.1.19", "10.226.77.2", "172.16.0.5", "127.0.0.1", "::1", "fd00::1")) {
            g.fail(ip, 20)
            assertEquals(Decision.Allowed, g.check(ip), ip)
        }
        assertTrue(!banFile.exists())
    }

    @Test
    fun `many failures across public IPs lock public login globally`() {
        val g = guard()
        repeat(LoginGuard.GLOBAL_MAX_FAILURES) { g.recordFailure("203.0.113.${it + 10}") }
        assertIs<Decision.Throttled>(g.check("198.51.100.200"))
        assertEquals(Decision.Allowed, g.check("192.168.1.19"))
        now += LoginGuard.GLOBAL_LOCK_MS
        assertEquals(Decision.Allowed, g.check("198.51.100.200"))
    }
}
