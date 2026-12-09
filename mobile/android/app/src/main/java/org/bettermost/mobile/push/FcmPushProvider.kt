package org.bettermost.mobile.push

import android.content.Context
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.firebase.messaging.FirebaseMessaging

class FcmPushProvider : PushProvider {
    companion object {
        const val PROVIDER_PREFIX = "android_rn"
    }

    override val providerPrefix: String = PROVIDER_PREFIX

    override fun isAvailable(context: Context): Boolean {
        return try {
            GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(context) == ConnectionResult.SUCCESS
        } catch (_: Throwable) {
            false
        }
    }

    override fun register(
        context: Context,
        onToken: (PushTokenResult) -> Unit,
        onError: (Throwable) -> Unit,
    ) {
        try {
            FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
                if (!task.isSuccessful) {
                    onError(task.exception ?: IllegalStateException("FCM token registration failed"))
                    return@addOnCompleteListener
                }
                val token = task.result.orEmpty()
                onToken(PushTokenResult(PROVIDER_PREFIX, token))
            }
        } catch (t: Throwable) {
            onError(t)
        }
    }
}
