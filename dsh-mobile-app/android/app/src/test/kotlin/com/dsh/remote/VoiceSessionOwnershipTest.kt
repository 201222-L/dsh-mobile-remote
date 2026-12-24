package com.dsh.remote

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 会话归属判定（纯逻辑，不依赖 Robolectric / 真机）。 */
class VoiceSessionOwnershipTest {
    @Test
    fun `旧客户端不带 id 时按原语义接受`() {
        assertTrue(VoiceSessionOwnership.matches(null, "vf1:1", "vf1:1"))
        assertTrue(VoiceSessionOwnership.matches(null, null, null))
    }

    @Test
    fun `本轮 id 命中当前录音或缓冲归属`() {
        assertTrue(VoiceSessionOwnership.matches("vf1:1", "vf1:1", null))
        // 触顶/后台停采后 recording 已清，但缓冲仍归本轮。
        assertTrue(VoiceSessionOwnership.matches("vf1:1", null, "vf1:1"))
    }

    @Test
    fun `旧轮次或另一个实例必须 no-op`() {
        assertFalse(VoiceSessionOwnership.matches("vf1:1", "vf2:3", "vf2:3"))
        assertFalse(VoiceSessionOwnership.matches("vf1:1", null, "vf2:3"))
        assertFalse(VoiceSessionOwnership.matches("vf1:1", null, null))
    }

    @Test
    fun `录音与缓冲同时存在时任一命中即可`() {
        assertTrue(VoiceSessionOwnership.matches("vf1:1", "vf1:1", "vf1:1"))
        assertFalse(VoiceSessionOwnership.matches("vf1:2", "vf1:1", "vf1:1"))
    }

    @Test
    fun `读线程收尾：只有自己仍是当前会话才清全局`() {
        val mine = Any()
        val other = Any()
        // 同一 record + 同一 id：可以清。
        assertTrue(
            VoiceSessionOwnership.shouldClearGlobal(
                sessionId = "vf1:1",
                recordingSessionId = "vf1:1",
                currentRecord = mine,
                ownRecord = mine,
            ),
        )
        // 旧客户端（无 id）且 record 仍是自己：可以清。
        assertTrue(
            VoiceSessionOwnership.shouldClearGlobal(null, "vf1:1", mine, mine),
        )
        // 全局已换成别人的 record：绝不能清（TOCTOU 的关键）。
        assertFalse(
            VoiceSessionOwnership.shouldClearGlobal("vf1:1", "vf1:1", other, mine),
        )
        // 会话 id 已被新会话替换：不能清。
        assertFalse(
            VoiceSessionOwnership.shouldClearGlobal("vf1:1", "vf1:2", mine, mine),
        )
        // 全局已空：不能清（幂等，只释放自己）。
        assertFalse(VoiceSessionOwnership.shouldClearGlobal("vf1:1", null, null, mine))
    }
}
