package com.gosuas.core.service;

import com.gosuas.core.entity.OrderNotification;
import com.gosuas.core.entity.ShopOrder;
import com.gosuas.core.repository.OrderNotificationRepository;
import jakarta.transaction.Transactional;
import lombok.RequiredArgsConstructor;
import org.springframework.data.domain.PageRequest;
import org.springframework.stereotype.Service;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.stream.Collectors;

/**
 * Vendor-facing order notifications. Currently fires only for customer-initiated
 * cancellations (an admin who cancels an order already sees it happen, live, in their own
 * UI — they don't need to be told about their own action).
 */
@Service
@RequiredArgsConstructor
public class OrderNotificationService {

    private static final String TYPE_ORDER_CANCELLED = "ORDER_CANCELLED";
    private static final int RECENT_LIMIT = 20;

    private final OrderNotificationRepository notificationRepository;

    /**
     * Called from within ShopOrderCancellationService.cancelOrder()'s transaction, so it
     * commits/rolls back atomically with the cancellation itself. The existsBy check is a
     * defensive second guard — cancelOrder() can only ever transition an order to CANCELLED
     * once (its own status check rejects a retry), so this should never actually find a
     * duplicate, but it costs nothing to make that guarantee explicit here too.
     */
    @Transactional
    public void notifyOrderCancelled(ShopOrder order) {
        if (notificationRepository.existsByTenantIdAndOrderIdAndType(order.getTenantId(), order.getId(), TYPE_ORDER_CANCELLED)) {
            return;
        }
        notificationRepository.save(OrderNotification.builder()
                .tenantId(order.getTenantId())
                .orderId(order.getId())
                .type(TYPE_ORDER_CANCELLED)
                .orderNo(order.getOrderNo())
                .customerName(order.getCustomerName())
                .cancellationReason(order.getCancellationReason())
                .amount(order.getTotalAmount())
                .read(false)
                .build());
    }

    public List<Map<String, Object>> listRecent(UUID tenantId) {
        return notificationRepository.findByTenantIdOrderByCreatedAtDesc(tenantId, PageRequest.of(0, RECENT_LIMIT))
                .getContent()
                .stream()
                .map(this::toMap)
                .collect(Collectors.toList());
    }

    public long unreadCount(UUID tenantId) {
        return notificationRepository.countByTenantIdAndReadFalse(tenantId);
    }

    @Transactional
    public void markRead(UUID id, UUID tenantId) {
        notificationRepository.findByIdAndTenantId(id, tenantId).ifPresent(n -> {
            n.setRead(true);
            notificationRepository.save(n);
        });
    }

    @Transactional
    public void markAllRead(UUID tenantId) {
        notificationRepository.markAllRead(tenantId);
    }

    private Map<String, Object> toMap(OrderNotification n) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", n.getId().toString());
        m.put("orderId", n.getOrderId().toString());
        m.put("type", n.getType());
        m.put("orderNo", n.getOrderNo());
        m.put("customerName", n.getCustomerName());
        m.put("cancellationReason", n.getCancellationReason());
        m.put("amount", n.getAmount());
        m.put("read", n.isRead());
        m.put("createdAt", n.getCreatedAt() != null ? n.getCreatedAt().toString() : null);
        return m;
    }
}
