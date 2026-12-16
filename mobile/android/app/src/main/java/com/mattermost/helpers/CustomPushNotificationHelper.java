package com.mattermost.helpers;

import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.PorterDuff;
import android.graphics.PorterDuffXfermode;
import android.graphics.Rect;
import android.graphics.RectF;
import android.os.Build;
import android.os.Bundle;
import android.text.TextUtils;
import android.util.Base64;

import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.Person;
import androidx.core.app.RemoteInput;
import androidx.core.graphics.drawable.IconCompat;

import org.bettermost.mobile.*;
import org.bettermost.mobile.push.FcmPushProvider;
import org.bettermost.mobile.push.PushProviderManager;
import com.mattermost.rnutils.helpers.NotificationHelper;
import com.nozbe.watermelondb.WMDatabase;
import com.mattermost.turbolog.TurboLog;

import java.io.IOException;
import java.security.KeyFactory;
import java.security.PublicKey;
import java.security.spec.X509EncodedKeySpec;
import java.util.Date;
import java.util.Objects;

import io.jsonwebtoken.Claims;
import io.jsonwebtoken.IncorrectClaimException;
import io.jsonwebtoken.JwtException;
import io.jsonwebtoken.Jwts;
import io.jsonwebtoken.MissingClaimException;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;

import static com.mattermost.helpers.database_extension.GeneralKt.getDatabaseForServer;
import static com.mattermost.helpers.database_extension.GeneralKt.getDeviceToken;
import static com.mattermost.helpers.database_extension.GeneralKt.getZeroPersistenceSigningKey;
import static com.mattermost.helpers.database_extension.GeneralKt.isZeroPersistenceServer;
import static com.mattermost.helpers.database_extension.SystemKt.queryConfigServerVersion;
import static com.mattermost.helpers.database_extension.SystemKt.queryConfigSigningKey;
import static com.mattermost.helpers.database_extension.SystemKt.queryCurrentUserId;
import static com.mattermost.helpers.database_extension.UserKt.getLastPictureUpdate;

public class CustomPushNotificationHelper {
    public static final String CHANNEL_HIGH_IMPORTANCE_ID = "channel_01";
    public static final String CHANNEL_MIN_IMPORTANCE_ID = "channel_02";
    public static final String KEY_TEXT_REPLY = "CAN_REPLY";
    public static final String NOTIFICATION_ID = "notificationId";
    public static final String NOTIFICATION = "notification";
    public static final String PUSH_TYPE_MESSAGE = "message";
    public static final String PUSH_TYPE_CLEAR = "clear";
    public static final String PUSH_TYPE_SESSION = "session";
    public static final String CATEGORY_CAN_REPLY = "CAN_REPLY";

    private static NotificationChannel mHighImportanceChannel;
    private static NotificationChannel mMinImportanceChannel;

    private static final OkHttpClient client = new OkHttpClient();

    private static final BitmapCache bitmapCache = new BitmapCache();

    private static void addMessagingStyleMessages(Context context, NotificationCompat.MessagingStyle messagingStyle, String conversationTitle, Bundle bundle) {
        String message = bundle.getString("message", bundle.getString("body"));
        String senderId = bundle.getString("sender_id");
        String serverUrl = bundle.getString("server_url");
        String type = bundle.getString("type");
        String urlOverride = bundle.getString("override_icon_url");
        if (senderId == null) {
            senderId = "sender_id";
        }
        String senderName = getSenderName(bundle);

        if (conversationTitle == null || !android.text.TextUtils.isEmpty(senderName.trim())) {
            message = removeSenderNameFromMessage(message, senderName);
        }

        long timestamp = new Date().getTime();
        Person.Builder sender = new Person.Builder()
                .setKey(senderId)
                .setName(senderName);

        if (serverUrl != null && type != null && !type.equals(CustomPushNotificationHelper.PUSH_TYPE_SESSION)) {
            try {
                Bitmap avatar = userAvatar(context, serverUrl, senderId, urlOverride);
                if (avatar != null) {
                    sender.setIcon(IconCompat.createWithBitmap(avatar));
                }
            } catch (IOException e) {
                e.printStackTrace();
            }
        }

        messagingStyle.addMessage(message, timestamp, sender.build());
    }

    private static void addNotificationExtras(NotificationCompat.Builder notification, Bundle bundle) {
        Bundle userInfoBundle = bundle.getBundle("userInfo");
        if (userInfoBundle == null) {
            userInfoBundle = new Bundle();
        }

        String channelId = bundle.getString("channel_id");
        if (channelId != null) {
            userInfoBundle.putString("channel_id", channelId);
        }

        String postId = bundle.getString("post_id");
        if (postId != null) {
            userInfoBundle.putString("post_id", postId);
        }

        String rootId = bundle.getString("root_id");
        if (rootId != null) {
            userInfoBundle.putString("root_id", rootId);
        }

        String crtEnabled = bundle.getString("is_crt_enabled");
        if (crtEnabled != null) {
            userInfoBundle.putString("is_crt_enabled", crtEnabled);
        }

        String serverUrl = bundle.getString("server_url");
        if (serverUrl != null) {
            userInfoBundle.putString("server_url", serverUrl);
        }

        notification.addExtras(userInfoBundle);
    }

    @SuppressLint("UnspecifiedImmutableFlag")
    private static void addNotificationReplyAction(Context context, NotificationCompat.Builder notification, Bundle bundle, int notificationId) {
        String postId = bundle.getString("post_id");
        String serverUrl = bundle.getString("server_url");
        boolean canReply = bundle.containsKey("category") && Objects.equals(bundle.getString("category"), CATEGORY_CAN_REPLY);

        if (android.text.TextUtils.isEmpty(postId) || serverUrl == null || !canReply) {
            return;
        }

        Intent replyIntent = new Intent(context, NotificationReplyBroadcastReceiver.class);
        replyIntent.setAction(KEY_TEXT_REPLY);
        replyIntent.putExtra(NOTIFICATION_ID, notificationId);
        replyIntent.putExtra(NOTIFICATION, bundle);

        PendingIntent replyPendingIntent;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            replyPendingIntent = PendingIntent.getBroadcast(
                    context,
                    notificationId,
                    replyIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE);
        } else {
            replyPendingIntent = PendingIntent.getBroadcast(
                    context,
                    notificationId,
                    replyIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT);
        }

        CharSequence title = context.getText(R.string.notification_reply);
        RemoteInput remoteInput = new RemoteInput.Builder(KEY_TEXT_REPLY)
                .setLabel(title)
                .build();

        int icon = R.drawable.ic_notif_action_reply;
        NotificationCompat.Action replyAction = new NotificationCompat.Action.Builder(icon, title, replyPendingIntent)
                .addRemoteInput(remoteInput)
                .setAllowGeneratedReplies(true)
                .build();

        notification
                .setShowWhen(true)
                .addAction(replyAction);
    }

    public static NotificationCompat.Builder createNotificationBuilder(Context context, PendingIntent intent, Bundle bundle, boolean createSummary) {
        final NotificationCompat.Builder notification = new NotificationCompat.Builder(context, CHANNEL_HIGH_IMPORTANCE_ID);

        String channelId = bundle.getString("channel_id");
        String postId = bundle.getString("post_id");
        String rootId = bundle.getString("root_id");
        int notificationId = postId != null ? postId.hashCode() : NotificationHelper.INSTANCE.MESSAGE_NOTIFICATION_ID;

        boolean is_crt_enabled = bundle.containsKey("is_crt_enabled") && Objects.equals(bundle.getString("is_crt_enabled"), "true");
        String groupId = is_crt_enabled && !android.text.TextUtils.isEmpty(rootId) ? rootId : channelId;

        addNotificationExtras(notification, bundle);
        setNotificationIcons(context, notification, bundle);
        setNotificationMessagingStyle(context, notification, bundle);
        setNotificationGroup(notification, groupId, createSummary);
        setNotificationBadgeType(notification);

        setNotificationChannel(context, notification);
        setNotificationDeleteIntent(context, notification, bundle, notificationId);
        addNotificationReplyAction(context, notification, bundle, notificationId);

        notification
                .setContentIntent(intent)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setPriority(Notification.PRIORITY_HIGH)
                .setCategory(Notification.CATEGORY_MESSAGE)
                .setAutoCancel(true);

        return notification;
    }

    public static void createNotificationChannels(Context context) {
        final NotificationManagerCompat notificationManager = NotificationManagerCompat.from(context);

        if (mHighImportanceChannel == null) {
            mHighImportanceChannel = new NotificationChannel(CHANNEL_HIGH_IMPORTANCE_ID, context.getText(R.string.notification_high_importance), NotificationManager.IMPORTANCE_HIGH);
            mHighImportanceChannel.setShowBadge(true);
            notificationManager.createNotificationChannel(mHighImportanceChannel);
        }

        if (mMinImportanceChannel == null) {
            mMinImportanceChannel = new NotificationChannel(CHANNEL_MIN_IMPORTANCE_ID, context.getText(R.string.notification_min_importance), NotificationManager.IMPORTANCE_MIN);
            mMinImportanceChannel.setShowBadge(true);
            notificationManager.createNotificationChannel(mMinImportanceChannel);
        }
    }

    public enum SignatureVerificationResult {
        VERIFIED,
        LEGACY_UNSIGNED_COMPAT,
        REJECTED
    }

    public static final class VerificationOutcome {
        public final SignatureVerificationResult result;
        public final String currentUserId;
        public final String signedUserId;

        public VerificationOutcome(SignatureVerificationResult result, String currentUserId) {
            this(result, currentUserId, null);
        }

        public VerificationOutcome(SignatureVerificationResult result, String currentUserId, String signedUserId) {
            this.result = result;
            this.currentUserId = currentUserId;
            this.signedUserId = signedUserId;
        }
    }

    public static final class JwtCheckResult {
        public final boolean valid;
        public final String signedUserId;

        public JwtCheckResult(boolean valid, String signedUserId) {
            this.valid = valid;
            this.signedUserId = signedUserId;
        }
    }

    public static String queryCurrentActiveUserId(final Context context, final String serverUrl) {
        if (serverUrl == null || serverUrl.isEmpty()) {
            return null;
        }
        DatabaseHelper dbHelper = DatabaseHelper.Companion.getInstance();
        if (dbHelper != null) {
            WMDatabase db = getDatabaseForServer(dbHelper, context, serverUrl);
            if (db != null) {
                try {
                    return queryCurrentUserId(db);
                } finally {
                    db.close();
                }
            }
            if (isZeroPersistenceServer(dbHelper, serverUrl)) {
                org.bettermost.mobile.push.ConfirmedServerRegistration confirmed =
                        PushProviderManager.INSTANCE.getConfirmedServerRegistrations(context).get(serverUrl);
                return (confirmed != null && !confirmed.getUserId().isEmpty()) ? confirmed.getUserId() : null;
            }
        }
        return null;
    }

    public static boolean verifySignature(final Context context, String signature, String serverUrl, String ackId) {
        return verifySignature(context, signature, serverUrl, ackId, FcmPushProvider.PROVIDER_PREFIX);
    }

    public static boolean verifySignature(final Context context, String signature, String serverUrl, String ackId, String deliveryProvider) {
        return verifySignatureWithOutcome(context, signature, serverUrl, ackId, deliveryProvider, null).result != SignatureVerificationResult.REJECTED;
    }

    public static VerificationOutcome verifySignatureWithOutcome(
            final Context context,
            String signature,
            String serverUrl,
            String ackId,
            String deliveryProvider,
            String notificationType
    ) {
        if (serverUrl == null || serverUrl.isEmpty()) {
            TurboLog.Companion.i("Bettermost Notifications Signature verification", "No server_url for server_id");
            return new VerificationOutcome(SignatureVerificationResult.REJECTED, null);
        }

        DatabaseHelper dbHelper = DatabaseHelper.Companion.getInstance();
        if (dbHelper == null) {
            TurboLog.Companion.i("Bettermost Notifications Signature verification", "Cannot access the database");
            return new VerificationOutcome(SignatureVerificationResult.REJECTED, null);
        }

        String globalToken = getDeviceToken(dbHelper);
        WMDatabase db = getDatabaseForServer(dbHelper, context, serverUrl);
        if (db == null) {
            boolean isZeroPersistence = isZeroPersistenceServer(dbHelper, serverUrl);
            String zeroPersistenceSigningKey = isZeroPersistence ? getZeroPersistenceSigningKey(dbHelper, serverUrl) : null;
            org.bettermost.mobile.push.ConfirmedServerRegistration confirmed =
                    PushProviderManager.INSTANCE.getConfirmedServerRegistrations(context).get(serverUrl);
            String confirmedUserId = (confirmed != null && !confirmed.getUserId().isEmpty()) ? confirmed.getUserId() : null;
            return evaluatePushSignatureOutcome(
                    context,
                    signature,
                    serverUrl,
                    ackId,
                    deliveryProvider,
                    notificationType,
                    false,
                    isZeroPersistence,
                    null,
                    zeroPersistenceSigningKey,
                    globalToken,
                    confirmedUserId
            );
        }

        String serverVersion;
        String signingKey;
        String currentUserId;
        try {
            serverVersion = queryConfigServerVersion(db);
            signingKey = queryConfigSigningKey(db);
            currentUserId = queryCurrentUserId(db);
        } finally {
            db.close();
        }
        return evaluatePushSignatureOutcome(
                context,
                signature,
                serverUrl,
                ackId,
                deliveryProvider,
                notificationType,
                true,
                false,
                serverVersion,
                signingKey,
                globalToken,
                currentUserId
        );
    }

    public static SignatureVerificationResult evaluatePushSignature(
            final Context context,
            final String signature,
            final String serverUrl,
            final String ackId,
            final String deliveryProvider,
            final String notificationType,
            final boolean serverDbAvailable,
            final boolean isZeroPersistence,
            final String serverVersion,
            final String signingKey,
            final String globalStoredDeviceToken,
            final String currentUserId
    ) {
        return evaluatePushSignatureOutcome(
                context,
                signature,
                serverUrl,
                ackId,
                deliveryProvider,
                notificationType,
                serverDbAvailable,
                isZeroPersistence,
                serverVersion,
                signingKey,
                globalStoredDeviceToken,
                currentUserId
        ).result;
    }

    /**
     * Exact production push signature verification policy returning both the
     * verification result and (for VERIFIED JWTs) the cryptographically signed
     * `user_id` claim when present (e.g. session wipe pushes):
     * - Non-FCM providers (e.g. huawei_rn) always require a valid ECDSA JWT
     *   (null, empty, and NO_SIGNATURE are rejected).
     * - Destructive session/wipe notifications (type="session") always require
     *   a valid ECDSA JWT; when the signed JWT includes `user_id` (as emitted
     *   by sendMobileWipeSignal), it must match the current active session user.
     * - Zero-persistence servers always require a valid ECDSA JWT.
     * - Explicit legacy compatibility (LEGACY_UNSIGNED_COMPAT, never VERIFIED)
     *   is restricted strictly to non-destructive legacy FCM pushes from known
     *   pre-signing servers (below 9.8.0/9.7.3/9.6.3/9.5.5/8.1.14, even when a
     *   9.4.x server exposed AsymmetricSigningPublicKey) on an authorized
     *   channel, and never enters trusted dedupe or non-ID-loaded delivery ACK.
     */
    public static VerificationOutcome evaluatePushSignatureOutcome(
            final Context context,
            final String signature,
            final String serverUrl,
            final String ackId,
            final String deliveryProvider,
            final String notificationType,
            final boolean serverDbAvailable,
            final boolean isZeroPersistence,
            final String serverVersion,
            final String signingKey,
            final String globalStoredDeviceToken,
            final String currentUserId
    ) {
        final String provider = (deliveryProvider == null || deliveryProvider.isEmpty())
                ? FcmPushProvider.PROVIDER_PREFIX
                : deliveryProvider;

        if (serverUrl == null || serverUrl.isEmpty()) {
            TurboLog.Companion.i("Bettermost Notifications Signature verification", "No server_url for server_id");
            return new VerificationOutcome(SignatureVerificationResult.REJECTED, currentUserId, null);
        }

        final boolean isLegacyFcm = FcmPushProvider.PROVIDER_PREFIX.equals(provider);
        final boolean isDestructiveSession = PUSH_TYPE_SESSION.equals(notificationType);
        final boolean isMissingSignature = (signature == null || signature.isEmpty());
        final boolean isExplicitNoSignature = "NO_SIGNATURE".equals(signature);

        if (isMissingSignature || isExplicitNoSignature) {
            if (!isLegacyFcm || isDestructiveSession || !serverDbAvailable || isZeroPersistence) {
                TurboLog.Companion.i("Bettermost Notifications Signature verification", "Unsigned notification rejected for non-FCM, destructive session, or unavailable DB");
                return new VerificationOutcome(SignatureVerificationResult.REJECTED, currentUserId, null);
            }

            if (serverVersionRequiresSignature(serverVersion)) {
                TurboLog.Companion.i("Bettermost Notifications Signature verification", "Server version should send signature");
                return new VerificationOutcome(SignatureVerificationResult.REJECTED, currentUserId, null);
            }

            if (!PushProviderManager.isChannelAllowedForUnsignedServer(context, serverUrl, provider, globalStoredDeviceToken, currentUserId)) {
                TurboLog.Companion.i("Bettermost Notifications Signature verification", "Unsigned notification rejected for unauthorized delivery channel");
                return new VerificationOutcome(SignatureVerificationResult.REJECTED, currentUserId, null);
            }

            return new VerificationOutcome(SignatureVerificationResult.LEGACY_UNSIGNED_COMPAT, currentUserId, null);
        }

        if (!serverDbAvailable && !isZeroPersistence) {
            TurboLog.Companion.i("Bettermost Notifications Signature verification", "Cannot access the server database");
            return new VerificationOutcome(SignatureVerificationResult.REJECTED, currentUserId, null);
        }

        if (signingKey == null || signingKey.isEmpty()) {
            TurboLog.Companion.i("Bettermost Notifications Signature verification", "No signing key");
            return new VerificationOutcome(SignatureVerificationResult.REJECTED, currentUserId, null);
        }

        java.util.List<String> allowed = PushProviderManager.getAllowedDeviceTokensForServer(
                context, serverUrl, provider, globalStoredDeviceToken, currentUserId
        );
        JwtCheckResult jwtResult = verifyJwtForAllowedTokensDetailed(signature, ackId, signingKey, allowed, notificationType, currentUserId);
        return jwtResult.valid
                ? new VerificationOutcome(SignatureVerificationResult.VERIFIED, currentUserId, jwtResult.signedUserId)
                : new VerificationOutcome(SignatureVerificationResult.REJECTED, currentUserId, null);
    }

    static boolean serverVersionRequiresSignature(String version) {
        if (version == null || !version.matches("[0-9]+(\\.[0-9]+)*")) {
            return true;
        }

        String[] parts = version.split("\\.");
        int major = parts.length > 0 ? Integer.parseInt(parts[0]) : 0;
        int minor = parts.length > 1 ? Integer.parseInt(parts[1]) : 0;
        int patch = parts.length > 2 ? Integer.parseInt(parts[2]) : 0;

        int[][] targets = {{9, 8, 0}, {9, 7, 3}, {9, 6, 3}, {9, 5, 5}, {8, 1, 14}};
        for (int i = 0; i < targets.length; i++) {
            boolean first = i == 0;
            int[] targetVersion = targets[i];
            int majorTarget = targetVersion[0];
            int minorTarget = targetVersion[1];
            int patchTarget = targetVersion[2];

            if (major > majorTarget) {
                return first;
            }
            if (major < majorTarget) {
                continue;
            }
            if (minor > minorTarget) {
                return first;
            }
            if (minor < minorTarget) {
                continue;
            }
            if (patch >= patchTarget) {
                return true;
            }
            return false;
        }
        return false;
    }

    public static boolean verifyJwtForAllowedTokens(String signature, String ackId, String signingKey, java.util.List<String> allowedDeviceTokens) {
        return verifyJwtForAllowedTokens(signature, ackId, signingKey, allowedDeviceTokens, null, null);
    }

    public static boolean verifyJwtForAllowedTokens(
            String signature,
            String ackId,
            String signingKey,
            java.util.List<String> allowedDeviceTokens,
            String notificationType,
            String expectedUserId
    ) {
        return verifyJwtForAllowedTokensDetailed(signature, ackId, signingKey, allowedDeviceTokens, notificationType, expectedUserId).valid;
    }

    public static JwtCheckResult verifyJwtForAllowedTokensDetailed(
            String signature,
            String ackId,
            String signingKey,
            java.util.List<String> allowedDeviceTokens,
            String notificationType,
            String expectedUserId
    ) {
        if (allowedDeviceTokens == null || allowedDeviceTokens.isEmpty()) {
            TurboLog.Companion.i("Bettermost Notifications Signature verification", "No authorized device token for server/channel");
            return new JwtCheckResult(false, null);
        }
        try {
            byte[] encoded = java.util.Base64.getMimeDecoder().decode(signingKey);
            KeyFactory kf = KeyFactory.getInstance("EC");
            PublicKey pubKey = kf.generatePublic(new X509EncodedKeySpec(encoded));

            Claims claims = Jwts.parser()
                    .require("ack_id", ackId)
                    .verifyWith(pubKey)
                    .build()
                    .parseSignedClaims(signature)
                    .getPayload();

            String deviceIdClaim = claims.get("device_id", String.class);
            if (deviceIdClaim == null || deviceIdClaim.isEmpty() || !allowedDeviceTokens.contains(deviceIdClaim)) {
                TurboLog.Companion.i("Bettermost Notifications Signature verification", "JWT device_id does not match authorized server/channel token");
                return new JwtCheckResult(false, null);
            }

            String signedUserId = claims.get("user_id", String.class);

            // For destructive session/wipe pushes, REQUIRE a non-empty signed
            // `user_id` claim (always emitted by server sendMobileWipeSignal,
            // never present on ordinary message/clear pushes) matching the
            // active session user. This prevents both cross-account stale wipes
            // and relay downgrades that rewrite an ordinary push to type=session.
            if (PUSH_TYPE_SESSION.equals(notificationType)) {
                if (signedUserId == null || signedUserId.isEmpty()) {
                    TurboLog.Companion.i("Bettermost Notifications Signature verification", "Session wipe JWT missing required signed user_id");
                    return new JwtCheckResult(false, null);
                }
                if (expectedUserId == null || expectedUserId.isEmpty() || !signedUserId.equals(expectedUserId)) {
                    TurboLog.Companion.i("Bettermost Notifications Signature verification", "Session wipe JWT user_id does not match active session user");
                    return new JwtCheckResult(false, null);
                }
            }
            return new JwtCheckResult(true, (signedUserId != null && !signedUserId.isEmpty()) ? signedUserId : null);
        } catch (MissingClaimException e) {
            TurboLog.Companion.i("Bettermost Notifications Signature verification", String.format("Missing claim: %s", e.getMessage()));
            e.printStackTrace();
            return new JwtCheckResult(false, null);
        } catch (IncorrectClaimException e) {
            TurboLog.Companion.i("Bettermost Notifications Signature verification", String.format("Incorrect claim: %s", e.getMessage()));
            e.printStackTrace();
            return new JwtCheckResult(false, null);
        } catch (JwtException e) {
            TurboLog.Companion.i("Bettermost Notifications Signature verification", String.format("Cannot verify JWT: %s", e.getMessage()));
            e.printStackTrace();
            return new JwtCheckResult(false, null);
        } catch (Exception e) {
            TurboLog.Companion.i("Bettermost Notifications Signature verification", String.format("Exception while parsing JWT: %s", e.getMessage()));
            e.printStackTrace();
            return new JwtCheckResult(false, null);
        }
    }

    private static Bitmap getCircleBitmap(Bitmap bitmap) {
        final Bitmap output = Bitmap.createBitmap(bitmap.getWidth(),
                bitmap.getHeight(), Bitmap.Config.ARGB_8888);
        final Canvas canvas = new Canvas(output);

        final int color = Color.RED;
        final Paint paint = new Paint();
        final Rect rect = new Rect(0, 0, bitmap.getWidth(), bitmap.getHeight());
        final RectF rectF = new RectF(rect);

        paint.setAntiAlias(true);
        canvas.drawARGB(0, 0, 0, 0);
        paint.setColor(color);
        canvas.drawOval(rectF, paint);

        paint.setXfermode(new PorterDuffXfermode(PorterDuff.Mode.SRC_IN));
        canvas.drawBitmap(bitmap, rect, rect, paint);

        bitmap.recycle();

        return output;
    }

    private static String getConversationTitle(Bundle bundle) {
        String title = bundle.getString("channel_name");

        if (android.text.TextUtils.isEmpty(title)) {
            title = bundle.getString("sender_name");
        }

        if (android.text.TextUtils.isEmpty(title)) {
            title = bundle.getString("title", "");
        }

        return title;
    }

    private static NotificationCompat.MessagingStyle getMessagingStyle(Context context, Bundle bundle) {
        NotificationCompat.MessagingStyle messagingStyle;
        final String senderId = "me";
        final String serverUrl = bundle.getString("server_url");
        final String type = bundle.getString("type");
        String urlOverride = bundle.getString("override_icon_url");

        Person.Builder sender = new Person.Builder()
                .setKey(senderId)
                .setName("Me");

        if (serverUrl != null && type != null && !type.equals(CustomPushNotificationHelper.PUSH_TYPE_SESSION)) {
            try {
                Bitmap avatar = userAvatar(context, serverUrl, "me", urlOverride);
                if (avatar != null) {
                    sender.setIcon(IconCompat.createWithBitmap(avatar));
                }
            } catch (IOException e) {
                e.printStackTrace();
            }
        }

        messagingStyle = new NotificationCompat.MessagingStyle(sender.build());

        String conversationTitle = getConversationTitle(bundle);
        setMessagingStyleConversationTitle(messagingStyle, conversationTitle, bundle);
        addMessagingStyleMessages(context, messagingStyle, conversationTitle, bundle);

        return messagingStyle;
    }

    private static String getSenderName(Bundle bundle) {
        String senderName = bundle.getString("sender_name");
        if (senderName != null) {
            return senderName;
        }

        String channelName = bundle.getString("channel_name");
        if (channelName != null && channelName.startsWith("@")) {
            return channelName;
        }

        String message = bundle.getString("message");
        if (message != null) {
            String name = message.split(":")[0];
            if (!name.equals(message)) {
                return name;
            }
        }

        return getConversationTitle(bundle);
    }

    private static String removeSenderNameFromMessage(String message, String senderName) {
        int index = message.indexOf(senderName);
        if (index == 0) {
            message = message.substring(senderName.length());
        }

        return message.replaceFirst(": ", "").trim();
    }

    private static void setMessagingStyleConversationTitle(NotificationCompat.MessagingStyle messagingStyle, String conversationTitle, Bundle bundle) {
        String channelName = getConversationTitle(bundle);
        String senderName = bundle.getString("sender_name");
        if (TextUtils.isEmpty(senderName)) {
            senderName = getSenderName(bundle);
        }

        if (conversationTitle != null && !channelName.equals(senderName)) {
            messagingStyle.setConversationTitle(conversationTitle);

            messagingStyle.setGroupConversation(true);
        }
    }

    private static void setNotificationBadgeType(NotificationCompat.Builder notification) {
        notification.setBadgeIconType(NotificationCompat.BADGE_ICON_LARGE);
    }

    private static void setNotificationChannel(Context context, NotificationCompat.Builder notification) {
        if (mHighImportanceChannel == null) {
            createNotificationChannels(context);
        }
        NotificationChannel notificationChannel = mHighImportanceChannel;
        notification.setChannelId(notificationChannel.getId());
    }

    private static void setNotificationDeleteIntent(Context context, NotificationCompat.Builder notification, Bundle bundle, int notificationId) {
        // Let's add a delete intent when the notification is dismissed
        final String PUSH_NOTIFICATION_EXTRA_NAME = "pushNotification";
        Intent delIntent = new Intent(context, NotificationDismissService.class);
        delIntent.putExtra(NOTIFICATION_ID, notificationId);
        delIntent.putExtra(PUSH_NOTIFICATION_EXTRA_NAME, bundle);
        @SuppressLint("UnspecifiedImmutableFlag")
        PendingIntent deleteIntent = PendingIntent.getService(context, (int) System.currentTimeMillis(), delIntent, PendingIntent.FLAG_ONE_SHOT | PendingIntent.FLAG_IMMUTABLE);
        notification.setDeleteIntent(deleteIntent);
    }

    private static void setNotificationMessagingStyle(Context context, NotificationCompat.Builder notification, Bundle bundle) {
        NotificationCompat.MessagingStyle messagingStyle = getMessagingStyle(context, bundle);
        notification.setStyle(messagingStyle);
    }

    private static void setNotificationGroup(NotificationCompat.Builder notification, String channelId, boolean setAsSummary) {
        notification.setGroup(channelId);

        if (setAsSummary) {
            // if this is the first notification for the channel then set as summary, otherwise skip
            notification.setGroupSummary(true);
        }
    }

    private static void setNotificationIcons(Context context, NotificationCompat.Builder notification, Bundle bundle) {
        String channelName = getConversationTitle(bundle);
        String senderName = bundle.getString("sender_name");
        String serverUrl = bundle.getString("server_url");
        String urlOverride = bundle.getString("override_icon_url");

        notification.setSmallIcon(R.mipmap.ic_notification);

        if (serverUrl != null && channelName.equals(senderName)) {
            try {
                String senderId = bundle.getString("sender_id");
                Bitmap avatar = userAvatar(context, serverUrl, senderId, urlOverride);
                if (avatar != null) {
                    notification.setLargeIcon(avatar);
                }
            } catch (IOException e) {
                e.printStackTrace();
            }
        }
    }

    private static Bitmap userAvatar(final Context context, @NonNull final String serverUrl, final String userId, final String urlOverride) throws IOException {
        try {
            Response response;
            Double lastUpdateAt = 0.0;
            if (!TextUtils.isEmpty(urlOverride)) {
                Request request = new Request.Builder().url(urlOverride).build();
                TurboLog.Companion.i("ReactNative", String.format("Fetch override profile image %s", urlOverride));
                response = client.newCall(request).execute();
            } else {
                DatabaseHelper dbHelper = DatabaseHelper.Companion.getInstance();
                if (dbHelper != null) {
                    WMDatabase db = getDatabaseForServer(dbHelper, context, serverUrl);
                    if (db != null) {
                        lastUpdateAt = getLastPictureUpdate(db, userId);
                        if (lastUpdateAt == null) {
                            lastUpdateAt = 0.0;
                        }
                        db.close();
                    }
                }
                Bitmap cached = bitmapCache.bitmap(userId, lastUpdateAt, serverUrl);
                if (cached != null) {
                    Bitmap bitmap = cached.copy(cached.getConfig(), false);
                    return getCircleBitmap(bitmap);
                }

                bitmapCache.removeBitmap(userId, serverUrl);
                String url = String.format("api/v4/users/%s/image", userId);
                TurboLog.Companion.i("ReactNative", String.format("Fetch profile image %s", url));
                response = Network.getSync(serverUrl, url, null);
            }

            if (response.code() == 200) {
                assert response.body() != null;
                byte[] bytes = Objects.requireNonNull(response.body()).bytes();
                Bitmap bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
                if (TextUtils.isEmpty(urlOverride) && !TextUtils.isEmpty(userId)) {
                    bitmapCache.insertBitmap(bitmap.copy(bitmap.getConfig(), false), userId, lastUpdateAt, serverUrl);
                }
                return getCircleBitmap(bitmap);
            }

            return null;
        } catch (Exception e) {
            e.printStackTrace();
            return null;
        }
    }
}
