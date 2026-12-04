package com.gosuas.core.controller;

import com.gosuas.core.config.TenantContext;
import com.gosuas.core.service.OrderNotificationService;
import lombok.RequiredArgsConstructor;
import org.springframework.web.bind.annotation.*;

import java.util.List;
import java.util.Map;
import java.util.UUID;

/** Vendor notification bell — tenant-scoped the same way as the rest of /api/admin/**. */
@RestController
@RequestMapping("/api/admin/notifications")
@RequiredArgsConstructor
public class OrderNotificationController {

    private final OrderNotificationService notificationService;

    @GetMapping
    public List<Map<String, Object>> list() {
        return notificationService.listRecent(TenantContext.getTenantId());
    }

    @GetMapping("/unread-count")
    public Map<String, Long> unreadCount() {
        return Map.of("count", notificationService.unreadCount(TenantContext.getTenantId()));
    }

    @PostMapping("/{id}/read")
    public Map<String, Boolean> markRead(@PathVariable UUID id) {
        notificationService.markRead(id, TenantContext.getTenantId());
        return Map.of("ok", true);
    }

    @PostMapping("/read-all")
    public Map<String, Boolean> markAllRead() {
        notificationService.markAllRead(TenantContext.getTenantId());
        return Map.of("ok", true);
    }
}
