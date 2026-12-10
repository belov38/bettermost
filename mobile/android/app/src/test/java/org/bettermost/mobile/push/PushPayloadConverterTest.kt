package org.bettermost.mobile.push

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PushPayloadConverterTest {

    @Test
    fun parsesNonEmptyDataMapAndSkipsNullValues() {
        val input = mapOf(
            "ack_id" to "ack-1",
            "type" to "message",
            "channel_id" to "ch-1",
            "post_id" to "post-1",
            "id_loaded" to "true",
            "empty_ignored" to null,
        )

        val parsed = PushPayloadConverter.parseDataMap(input, null)

        assertEquals(5, parsed.size)
        assertEquals("ack-1", parsed["ack_id"])
        assertEquals("message", parsed["type"])
        assertEquals("ch-1", parsed["channel_id"])
        assertEquals("post-1", parsed["post_id"])
        assertEquals("true", parsed["id_loaded"])
    }

    @Test
    fun fallsBackToRawJsonStringWhenDataMapIsEmpty() {
        val rawJson = """{"ack_id":"ack-2","type":"clear","channel_id":"ch-2","is_crt_enabled":"true","signature":"sig-1"}"""

        val parsed = PushPayloadConverter.parseDataMap(emptyMap(), rawJson)

        assertEquals(5, parsed.size)
        assertEquals("ack-2", parsed["ack_id"])
        assertEquals("clear", parsed["type"])
        assertEquals("ch-2", parsed["channel_id"])
        assertEquals("true", parsed["is_crt_enabled"])
        assertEquals("sig-1", parsed["signature"])
    }

    @Test
    fun returnsEmptyMapForMalformedOrBlankPayloads() {
        assertTrue(PushPayloadConverter.parseDataMap(null, null).isEmpty())
        assertTrue(PushPayloadConverter.parseDataMap(emptyMap(), "   ").isEmpty())
        assertTrue(PushPayloadConverter.parseDataMap(emptyMap(), "{not valid json").isEmpty())
    }
}
