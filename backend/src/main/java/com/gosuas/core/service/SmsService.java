package com.gosuas.core.service;

import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;

/**
 * SMS delivery via Fast2SMS (https://fast2sms.com).
 *
 * Production setup:
 *   Set the environment variable FAST2SMS_API_KEY to your Fast2SMS API key.
 *   The key is available from your Fast2SMS dashboard under "Dev API".
 *
 * Development / no-key mode:
 *   If FAST2SMS_API_KEY is not set, OTPs are logged at WARN level so developers
 *   can verify the flow without an SMS account. This mode must NOT be used in production.
 */
@Service
@Slf4j
public class SmsService {

    @Value("${fast2sms.api.key:}")
    private String apiKey;

    private final HttpClient httpClient = HttpClient.newHttpClient();

    /**
     * Sends a 6-digit OTP to the given Indian mobile number.
     * @throws RuntimeException if the SMS provider returns an error.
     */
    public void sendOtp(String phone, String otp) {
        if (apiKey == null || apiKey.isBlank()) {
            // Dev mode: log OTP so developers can test without SMS credentials.
            // WARNING: Never deploy to production without configuring FAST2SMS_API_KEY.
            log.warn("[SMS-DEV] OTP for {} is {} — configure FAST2SMS_API_KEY to send real SMS", phone, otp);
            return;
        }

        try {
            String body = "route=otp&numbers=" + phone + "&variables_values=" + otp + "&flash=0";
            HttpRequest request = HttpRequest.newBuilder()
                    .uri(URI.create("https://www.fast2sms.com/dev/bulkV2"))
                    .header("authorization", apiKey)
                    .header("Content-Type", "application/x-www-form-urlencoded")
                    .POST(HttpRequest.BodyPublishers.ofString(body))
                    .build();

            HttpResponse<String> response = httpClient.send(request, HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() != 200 || response.body().contains("\"return\":false")) {
                log.error("Fast2SMS error for {}: {} — {}", phone, response.statusCode(), response.body());
                throw new RuntimeException("Failed to send OTP. Please try again.");
            }
            log.info("OTP sent via Fast2SMS to {}", phone);
        } catch (RuntimeException e) {
            throw e;
        } catch (Exception e) {
            log.error("SMS send failed for {}: {}", phone, e.getMessage());
            throw new RuntimeException("Failed to send OTP. Please try again.");
        }
    }
}