package com.gosuas.core.config;

import lombok.RequiredArgsConstructor;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.CacheControl;
import org.springframework.web.servlet.config.annotation.CorsRegistry;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.ResourceHandlerRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

@Configuration
@RequiredArgsConstructor
public class WebConfig implements WebMvcConfigurer {

    @Value("${upload.dir}")
    private String uploadDir;

    private final TenantPlanInterceptor tenantPlanInterceptor;

    @Override
    public void addCorsMappings(CorsRegistry registry) {
        // CORS is handled by SecurityConfig.corsConfigurationSource()
        // This override intentionally left minimal to avoid duplication
    }

    @Override
    public void addInterceptors(InterceptorRegistry registry) {
        registry.addInterceptor(tenantPlanInterceptor)
                .addPathPatterns("/api/**")
                .excludePathPatterns(
                        // Already permitAll in SecurityConfig — excluded for safety
                        "/api/auth/**",
                        "/api/public/**",
                        "/api/payment/**",
                        "/api/barcodes/**",
                        "/api/customer/**",
                        // Expired tenants MUST be able to view plan state and complete renewal
                        "/api/tenant/info",
                        "/api/tenant/upgrade-plan"
                );
    }

    @Override
    public void addResourceHandlers(ResourceHandlerRegistry registry) {
        String location = uploadDir.endsWith("/") ? uploadDir : uploadDir + "/";
        registry.addResourceHandler("/uploads/**")
                .addResourceLocations("file:" + location)
                .setCacheControl(CacheControl.noCache());
    }
}
