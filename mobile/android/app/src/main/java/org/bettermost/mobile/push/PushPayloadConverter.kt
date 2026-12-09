package org.bettermost.mobile.push

import android.os.Bundle
import org.json.JSONObject

/**
 * Converts push provider data message maps or JSON strings into a flat
 * string map / Android [Bundle] compatible with `CustomPushNotification`.
 */
object PushPayloadConverter {
    fun parseDataMap(dataMap: Map<String, String?>?, rawJson: String?): Map<String, String> {
        if (!dataMap.isNullOrEmpty()) {
            val cleaned = LinkedHashMap<String, String>(dataMap.size)
            for ((key, value) in dataMap) {
                if (key.isNotEmpty() && value != null) {
                    cleaned[key] = value
                }
            }
            if (cleaned.isNotEmpty()) {
                return cleaned
            }
        }

        if (rawJson.isNullOrBlank()) {
            return emptyMap()
        }

        return try {
            val json = JSONObject(rawJson)
            val result = LinkedHashMap<String, String>(json.length())
            val keys = json.keys()
            while (keys.hasNext()) {
                val key = keys.next()
                if (key.isNotEmpty() && !json.isNull(key)) {
                    result[key] = json.optString(key, "")
                }
            }
            result
        } catch (_: Exception) {
            emptyMap()
        }
    }

    fun toBundle(dataMap: Map<String, String?>?, rawJson: String?): Bundle {
        val parsed = parseDataMap(dataMap, rawJson)
        val bundle = Bundle(parsed.size)
        for ((key, value) in parsed) {
            bundle.putString(key, value)
        }
        return bundle
    }
}
