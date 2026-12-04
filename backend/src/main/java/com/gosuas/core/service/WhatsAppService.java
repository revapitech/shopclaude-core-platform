package com.gosuas.core.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.env.Environment;
import org.springframework.stereotype.Service;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;

/**
 * Sends customer login OTPs via the official Meta WhatsApp Business Cloud API
 * (https://developers.facebook.com/docs/whatsapp/cloud-api/guides/send-message-templates),
 * using a pre-approved "Authentication" template so this works for any store/tenant without
 * per-store configuration.
 *
 * Production setup:
 *   1. Create a WhatsApp Business Account and a phone number in Meta Business Manager.
 *   2. Submit an Authentication template (Business Manager > Account Tools > Message Templates)
 *      with a body placeholder for the code and a "Copy Code" button. Wait for Meta approval.
 *   3. Set these environment variables on the backend:
 *        WHATSAPP_ACCESS_TOKEN        permanent system-user access token (never the temp token)
 *        WHATSAPP_PHONE_NUMBER_ID     the "Phone number ID" from the API Setup page
 *        WHATSAPP_BUSINESS_ACCOUNT_ID the WhatsApp Business Account ID (kept for template
 *                                     management / lookups; not required on the send call itself)
 *        WHATSAPP_API_VERSION         e.g. v21.0
 *        WHATSAPP_OTP_TEMPLATE_NAME   the approved template's name
 *        WHATSAPP_TEMPLATE_LANGUAGE   the template's language code, e.g. en_US
 *
 * NOTE ON THE "COPY CODE" BUTTON: the exact button sub_type/parameter field names for
 * Authentication templates (copy_code vs url, "coupon_code" vs "text") have changed between
 * Graph API versions — verify the current schema for WHATSAPP_API_VERSION against Meta's
 * "Authentication Templates" docs before going live, and adjust buildTemplatePayload() if needed.
 * The body parameter (the OTP digits) is stable across versions and is what this code relies on.
 *
 * Dev / no-credentials mode: if the above are not configured, OTPs are logged at WARN level
 * instead of sent, so the login flow can be exercised locally. This fallback is hard-disabled
 * whenever the "prod" or "shopclaude" Spring profile is active — a missing WhatsApp credential
 * in production is a configuration error that must fail loudly, never a silent fake "success".
 */
@Service
@Slf4j
@RequiredArgsConstructor
public class WhatsAppService {

    private static final Set<String> PRODUCTION_PROFILES = Set.of("prod", "shopclaude");

    private final Environment environment;

    @Value("${whatsapp.access-token:}")
    private String accessToken;

    @Value("${whatsapp.phone-number-id:}")
    private String phoneNumberId;

    @Value("${whatsapp.api-version:v21.0}")
    private String apiVersion;

    @Value("${whatsapp.otp-template-name:otp_login}")
    private String templateName;

    @Value("${whatsapp.template-language:en_US}")
    private String templateLanguage;

    @Value("${whatsapp.default-country-code:91}")
    private String defaultCountryCode;

    @Value("${whatsapp.dev-fallback-enabled:true}")
    private boolean devFallbackEnabled;

    private final HttpClient httpClient = HttpClient.newHttpClient();
    private final ObjectMapper objectMapper = new ObjectMapper();

    // Dev-fallback-only convenience cache so local testing doesn't require reading backend
    // logs: populated exclusively inside the dev-fallback branch below (never touched on the
    // real-WhatsApp send path), so it can only ever hold a value when WhatsApp isn't configured
    // and we're not in a production profile — see peekDevOtp().
    private final ConcurrentMap<String, String> devOtpCache = new ConcurrentHashMap<>();

    /**
     * Sends a 6-digit OTP to the customer's WhatsApp number.
     * @param nationalPhone 10-digit national number, already validated/normalized by the caller.
     * @throws RuntimeException if WhatsApp delivery fails or isn't configured in production.
     */
    public void sendOtp(String nationalPhone, String otp) {
        boolean configured = !isBlank(accessToken) && !isBlank(phoneNumberId);

        if (!configured) {
            if (isProductionProfile()) {
                log.error("WhatsApp OTP delivery is not configured (missing WHATSAPP_ACCESS_TOKEN / " +
                        "WHATSAPP_PHONE_NUMBER_ID) while running a production profile.");
                throw new RuntimeException("OTP delivery is temporarily unavailable. Please try again later.");
            }
            if (!devFallbackEnabled) {
                throw new RuntimeException("WhatsApp OTP delivery is not configured.");
            }
            log.warn("[WHATSAPP-DEV] OTP for {} is {} — configure WHATSAPP_ACCESS_TOKEN and " +
                    "WHATSAPP_PHONE_NUMBER_ID to send real WhatsApp messages", mask(nationalPhone), otp);
            devOtpCache.put(nationalPhone, otp);
            return;
        }

        String to = defaultCountryCode + nationalPhone;
        String payload = buildTemplatePayload(to, otp);

        try {
            HttpRequest request = HttpRequest.newBuilder()
                    .uri(URI.create("https://graph.facebook.com/" + apiVersion + "/" + phoneNumberId + "/messages"))
                    .header("Authorization", "Bearer " + accessToken)
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(payload))
                    .build();

            HttpResponse<String> response = httpClient.send(request, HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() / 100 != 2) {
                log.error("WhatsApp API error ({}) sending OTP to {}: {}",
                        response.statusCode(), mask(nationalPhone), response.body());
                throw new RuntimeException("Failed to send OTP via WhatsApp. Please try again.");
            }
            log.info("WhatsApp OTP sent to {}", mask(nationalPhone));
        } catch (RuntimeException e) {
            throw e;
        } catch (Exception e) {
            log.error("WhatsApp send failed for {}: {}", mask(nationalPhone), e.getMessage());
            throw new RuntimeException("Failed to send OTP via WhatsApp. Please try again.");
        }
    }

    private String buildTemplatePayload(String to, String otp) {
        ObjectNode root = objectMapper.createObjectNode();
        root.put("messaging_product", "whatsapp");
        root.put("to", to);
        root.put("type", "template");

        ObjectNode template = root.putObject("template");
        template.put("name", templateName);
        template.putObject("language").put("code", templateLanguage);

        ArrayNode components = template.putArray("components");

        ObjectNode body = components.addObject();
        body.put("type", "body");
        ArrayNode bodyParams = body.putArray("parameters");
        bodyParams.addObject().put("type", "text").put("text", otp);

        // "Copy Code" button on the Authentication template — see class-level note on
        // verifying this schema against the current Graph API version before go-live.
        ObjectNode button = components.addObject();
        button.put("type", "button");
        button.put("sub_type", "url");
        button.put("index", "0");
        ArrayNode buttonParams = button.putArray("parameters");
        buttonParams.addObject().put("type", "text").put("text", otp);

        return root.toString();
    }

    /**
     * Dev-testing convenience only: returns (and consumes) the last OTP generated for this
     * number while running in dev-fallback mode, so local/CI testing can fetch it instead of
     * grepping logs. Always empty once real WhatsApp credentials are configured or in a
     * production profile, since devOtpCache is never written to on those paths.
     */
    public Optional<String> peekDevOtp(String nationalPhone) {
        if (isProductionProfile() || !devFallbackEnabled) return Optional.empty();
        return Optional.ofNullable(devOtpCache.remove(nationalPhone));
    }

    private boolean isProductionProfile() {
        for (String profile : environment.getActiveProfiles()) {
            if (PRODUCTION_PROFILES.contains(profile.toLowerCase())) return true;
        }
        return false;
    }

    private boolean isBlank(String s) {
        return s == null || s.isBlank();
    }

    private String mask(String phone) {
        if (phone == null || phone.length() < 4) return "***";
        return "***" + phone.substring(phone.length() - 4);
    }
}
