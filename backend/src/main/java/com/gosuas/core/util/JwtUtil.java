package com.gosuas.core.util;

import io.jsonwebtoken.Claims;
import io.jsonwebtoken.Jwts;
import io.jsonwebtoken.security.Keys;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import javax.crypto.SecretKey;
import java.nio.charset.StandardCharsets;
import java.util.Date;
import java.util.UUID;

@Component
public class JwtUtil {

    @Value("${jwt.secret}")
    private String secret;

    @Value("${jwt.expiration-ms:86400000}")
    private long expirationMs;

    private SecretKey getKey() {
        return Keys.hmacShaKeyFor(secret.getBytes(StandardCharsets.UTF_8));
    }

    /** Customer storefront JWT — 7 days expiry, role = "CUSTOMER". */
    public String generateCustomer(UUID customerId, UUID tenantId, String subdomain) {
        return Jwts.builder()
                .subject(customerId.toString())
                .claim("role", "CUSTOMER")
                .claim("tenantId", tenantId.toString())
                .claim("subdomain", subdomain)
                .expiration(new Date(System.currentTimeMillis() + 7L * 24 * 60 * 60 * 1000))
                .signWith(getKey())
                .compact();
    }

    public String generate(UUID userId, UUID tenantId, String role, String subdomain) {
        var builder = Jwts.builder()
                .subject(userId.toString())
                .claim("role", role);
        if (tenantId != null) {
            builder.claim("tenantId", tenantId.toString());
            builder.claim("subdomain", subdomain);
        }
        return builder
                .expiration(new Date(System.currentTimeMillis() + expirationMs))
                .signWith(getKey())
                .compact();
    }

    public Claims parse(String token) {
        return Jwts.parser()
                .verifyWith(getKey())
                .build()
                .parseSignedClaims(token)
                .getPayload();
    }

    public boolean isValid(String token) {
        try {
            parse(token);
            return true;
        } catch (Exception e) {
            return false;
        }
    }
}
