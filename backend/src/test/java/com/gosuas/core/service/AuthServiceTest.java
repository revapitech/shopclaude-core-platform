package com.gosuas.core.service;

import com.gosuas.core.dto.LoginRequest;
import com.gosuas.core.dto.LoginResponse;
import com.gosuas.core.dto.SignupRequest;
import com.gosuas.core.entity.Tenant;
import com.gosuas.core.entity.User;
import com.gosuas.core.repository.TenantRepository;
import com.gosuas.core.repository.UserRepository;
import com.gosuas.core.util.JwtUtil;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.InjectMocks;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.mockito.junit.jupiter.MockitoSettings;
import org.mockito.quality.Strictness;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.test.util.ReflectionTestUtils;

import java.util.Optional;
import java.util.UUID;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

@ExtendWith(MockitoExtension.class)
@MockitoSettings(strictness = Strictness.LENIENT)
class AuthServiceTest {

    @Mock TenantRepository   tenantRepository;
    @Mock UserRepository     userRepository;
    @Mock PasswordEncoder    passwordEncoder;
    @Mock JwtUtil            jwtUtil;
    @InjectMocks AuthService authService;

    private final UUID tenantId = UUID.randomUUID();
    private final UUID userId   = UUID.randomUUID();
    private Tenant tenant;
    private User   user;

    @BeforeEach
    void setUp() {
        // inject @Value field (razorpayKeySecret is only needed for signup payment verification)
        ReflectionTestUtils.setField(authService, "razorpayKeySecret", "test-secret");

        tenant = Tenant.builder()
                .id(tenantId).name("Test Shop").subdomain("testshop")
                .ownerEmail("owner@test.com").plan("STARTER").status("ACTIVE")
                .build();

        user = User.builder()
                .id(userId).tenantId(tenantId)
                .email("owner@test.com").passwordHash("hashed-pw")
                .role("OWNER").name("Test Owner")
                .build();
    }

    // ── Normal tenant login ───────────────────────────────────────────────────

    @Test
    void login_validCredentials_returnsToken() {
        when(tenantRepository.findBySubdomain("testshop")).thenReturn(Optional.of(tenant));
        when(userRepository.findByEmailAndTenantId("owner@test.com", tenantId)).thenReturn(Optional.of(user));
        when(passwordEncoder.matches("secret", "hashed-pw")).thenReturn(true);
        when(jwtUtil.generate(userId, tenantId, "OWNER", "testshop")).thenReturn("tok.en");

        LoginResponse resp = authService.login(new LoginRequest("owner@test.com", "secret", "testshop"));

        assertThat(resp.token()).isEqualTo("tok.en");
        assertThat(resp.role()).isEqualTo("OWNER");
        assertThat(resp.subdomain()).isEqualTo("testshop");
    }

    @Test
    void login_wrongPassword_throws() {
        when(tenantRepository.findBySubdomain("testshop")).thenReturn(Optional.of(tenant));
        when(userRepository.findByEmailAndTenantId("owner@test.com", tenantId)).thenReturn(Optional.of(user));
        when(passwordEncoder.matches("wrong", "hashed-pw")).thenReturn(false);

        assertThatThrownBy(() -> authService.login(new LoginRequest("owner@test.com", "wrong", "testshop")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("Invalid email or password");
    }

    @Test
    void login_unknownEmail_throws() {
        when(tenantRepository.findBySubdomain("testshop")).thenReturn(Optional.of(tenant));
        when(userRepository.findByEmailAndTenantId("nobody@test.com", tenantId)).thenReturn(Optional.empty());

        assertThatThrownBy(() -> authService.login(new LoginRequest("nobody@test.com", "pw", "testshop")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("Invalid email or password");
    }

    @Test
    void login_unknownSubdomain_throws() {
        when(tenantRepository.findBySubdomain("ghost")).thenReturn(Optional.empty());

        assertThatThrownBy(() -> authService.login(new LoginRequest("owner@test.com", "pw", "ghost")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("Shop not found");
    }

    // ── SuperAdmin login ──────────────────────────────────────────────────────

    @Test
    void login_superAdminSubdomain_authenticatesViaRole() {
        UUID saId = UUID.randomUUID();
        User superadmin = User.builder()
                .id(saId).tenantId(null)
                .email("owner@theshopclaude.com").passwordHash("sa-hash")
                .role("SUPERADMIN").name("Platform Admin")
                .build();

        when(userRepository.findByEmailAndRole("owner@theshopclaude.com", "SUPERADMIN"))
                .thenReturn(Optional.of(superadmin));
        when(passwordEncoder.matches("sa-pw", "sa-hash")).thenReturn(true);
        when(jwtUtil.generate(saId, null, "SUPERADMIN", null)).thenReturn("sa.token");

        LoginResponse resp = authService.login(
                new LoginRequest("owner@theshopclaude.com", "sa-pw", "admin"));

        assertThat(resp.token()).isEqualTo("sa.token");
        assertThat(resp.role()).isEqualTo("SUPERADMIN");
    }

    @Test
    void login_superAdminSubdomain_wrongPassword_throws() {
        UUID saId = UUID.randomUUID();
        User superadmin = User.builder()
                .id(saId).tenantId(null).email("owner@theshopclaude.com")
                .passwordHash("sa-hash").role("SUPERADMIN").name("Platform Admin")
                .build();

        when(userRepository.findByEmailAndRole("owner@theshopclaude.com", "SUPERADMIN"))
                .thenReturn(Optional.of(superadmin));
        when(passwordEncoder.matches("wrong", "sa-hash")).thenReturn(false);

        assertThatThrownBy(() -> authService.login(
                new LoginRequest("owner@theshopclaude.com", "wrong", "admin")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("Invalid credentials");
    }

    @Test
    void login_superAdminSubdomain_nonSuperadminEmail_throws() {
        when(userRepository.findByEmailAndRole("notadmin@test.com", "SUPERADMIN"))
                .thenReturn(Optional.empty());

        assertThatThrownBy(() -> authService.login(
                new LoginRequest("notadmin@test.com", "pw", "admin")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("Invalid credentials");
    }

    // ── Subdomain normalisation (lowercase + trim) ────────────────────────────

    @Test
    void login_subdomainWithUppercase_findsTenant() {
        // Signup stores lowercase; login must normalise before lookup so "TestShop" finds "testshop"
        when(tenantRepository.findBySubdomain("testshop")).thenReturn(Optional.of(tenant));
        when(userRepository.findByEmailAndTenantId("owner@test.com", tenantId)).thenReturn(Optional.of(user));
        when(passwordEncoder.matches("secret", "hashed-pw")).thenReturn(true);
        when(jwtUtil.generate(userId, tenantId, "OWNER", "testshop")).thenReturn("tok.en");

        LoginResponse resp = authService.login(new LoginRequest("owner@test.com", "secret", "TestShop"));

        assertThat(resp.subdomain()).isEqualTo("testshop");
        verify(tenantRepository).findBySubdomain("testshop");
    }

    @Test
    void login_subdomainWithWhitespace_trimmedAndNormalized() {
        when(tenantRepository.findBySubdomain("testshop")).thenReturn(Optional.of(tenant));
        when(userRepository.findByEmailAndTenantId("owner@test.com", tenantId)).thenReturn(Optional.of(user));
        when(passwordEncoder.matches("secret", "hashed-pw")).thenReturn(true);
        when(jwtUtil.generate(userId, tenantId, "OWNER", "testshop")).thenReturn("tok.en");

        LoginResponse resp = authService.login(new LoginRequest("owner@test.com", "secret", "  testshop  "));

        assertThat(resp.subdomain()).isEqualTo("testshop");
        verify(tenantRepository).findBySubdomain("testshop");
    }

    @Test
    void login_newlyCreatedShop_loginSucceeds() {
        // Verifies the standard: signup stores lowercase subdomain, login finds it
        when(tenantRepository.findBySubdomain("abhijithstore")).thenReturn(Optional.of(
                Tenant.builder().id(tenantId).name("Abhijith Store").subdomain("abhijithstore")
                        .ownerEmail("owner@test.com").plan("FREE").status("ACTIVE").build()));
        when(userRepository.findByEmailAndTenantId("owner@test.com", tenantId)).thenReturn(Optional.of(user));
        when(passwordEncoder.matches("pass123", "hashed-pw")).thenReturn(true);
        when(jwtUtil.generate(userId, tenantId, "OWNER", "abhijithstore")).thenReturn("tok.abhijith");

        LoginResponse resp = authService.login(new LoginRequest("owner@test.com", "pass123", "abhijithstore"));

        assertThat(resp.token()).isEqualTo("tok.abhijith");
        assertThat(resp.shopName()).isEqualTo("Abhijith Store");
    }

    // ── Case insensitivity for 'admin' subdomain ───────────────────────────────

    @Test
    void login_superAdminSubdomain_isCaseInsensitive() {
        // "ADMIN" should hit the superadmin path, not a tenant lookup
        when(userRepository.findByEmailAndRole("owner@theshopclaude.com", "SUPERADMIN"))
                .thenReturn(Optional.empty());

        assertThatThrownBy(() -> authService.login(
                new LoginRequest("owner@theshopclaude.com", "pw", "ADMIN")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("Invalid credentials");

        // verify we never looked up a tenant with subdomain "ADMIN"
        verify(tenantRepository, never()).findBySubdomain(anyString());
    }

    // ── Tenant isolation: JWT carries tenantId, not subdomain ─────────────────

    @Test
    void login_jwtContainsTenantId_notSubdomain() {
        when(tenantRepository.findBySubdomain("testshop")).thenReturn(Optional.of(tenant));
        when(userRepository.findByEmailAndTenantId("owner@test.com", tenantId)).thenReturn(Optional.of(user));
        when(passwordEncoder.matches("pw", "hashed-pw")).thenReturn(true);
        when(jwtUtil.generate(userId, tenantId, "OWNER", "testshop")).thenReturn("tok");

        authService.login(new LoginRequest("owner@test.com", "pw", "testshop"));

        // verify JWT is generated with the DB-verified tenantId UUID, not just the subdomain string
        verify(jwtUtil).generate(userId, tenantId, "OWNER", "testshop");
    }

    // ── Signup field validation ────────────────────────────────────────────────

    /** Builds a request that passes every validation rule; a single field can be overridden per test. */
    private SignupRequest validSignup(String ownerName, String ownerEmail, String phoneNumber, String password) {
        return new SignupRequest(
                "New Shop", "newshop", ownerName, ownerEmail, phoneNumber, password,
                "FREE", "MONTHLY", null, null, null, null, null);
    }

    private void stubNoDuplicates() {
        when(tenantRepository.existsBySubdomain("newshop")).thenReturn(false);
        when(userRepository.existsByEmail(anyString())).thenReturn(false);
        when(tenantRepository.existsByPhoneNumber(anyString())).thenReturn(false);
        when(passwordEncoder.encode(anyString())).thenReturn("hashed");
        when(jwtUtil.generate(any(), any(), anyString(), anyString())).thenReturn("tok.en");
    }

    @Test
    void signup_validInputs_createsAccount() {
        stubNoDuplicates();

        LoginResponse resp = authService.signup(validSignup("Jane Doe", "jane@example.com", "9876543210", "Str0ng!Pass"));

        assertThat(resp.token()).isEqualTo("tok.en");
        verify(tenantRepository).save(any(Tenant.class));
        verify(userRepository).save(any(User.class));
    }

    @Test
    void signup_nameWithSpaces_accepted() {
        stubNoDuplicates();
        assertThatCode(() -> authService.signup(validSignup("Anne Marie", "anne@example.com", "", "Str0ng!Pass")))
                .doesNotThrowAnyException();
    }

    @Test
    void signup_nameNumbersOnly_throws() {
        assertThatThrownBy(() -> authService.signup(validSignup("12345", "jane@example.com", "", "Str0ng!Pass")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("valid name");
    }

    @Test
    void signup_nameSpecialCharsOnly_throws() {
        assertThatThrownBy(() -> authService.signup(validSignup("####", "jane@example.com", "", "Str0ng!Pass")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("valid name");
    }

    @Test
    void signup_nameTooShort_throws() {
        assertThatThrownBy(() -> authService.signup(validSignup("A", "jane@example.com", "", "Str0ng!Pass")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("valid name");
    }

    @Test
    void signup_nameBlank_throws() {
        assertThatThrownBy(() -> authService.signup(validSignup("   ", "jane@example.com", "", "Str0ng!Pass")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("valid name");
    }

    @Test
    void signup_invalidEmail_throws() {
        assertThatThrownBy(() -> authService.signup(validSignup("Jane Doe", "not-an-email", "", "Str0ng!Pass")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("valid email");
    }

    @Test
    void signup_emailWithSurroundingSpaces_trimmedAndAccepted() {
        stubNoDuplicates();
        LoginResponse resp = authService.signup(validSignup("Jane Doe", "  jane@example.com  ", "", "Str0ng!Pass"));
        assertThat(resp.token()).isEqualTo("tok.en");
        verify(userRepository).save(argThat(u -> u.getEmail().equals("jane@example.com")));
    }

    @Test
    void signup_phoneOptional_blankAccepted() {
        stubNoDuplicates();
        assertThatCode(() -> authService.signup(validSignup("Jane Doe", "jane@example.com", "", "Str0ng!Pass")))
                .doesNotThrowAnyException();
        verify(tenantRepository, never()).existsByPhoneNumber(anyString());
    }

    @Test
    void signup_phoneWithLetters_throws() {
        assertThatThrownBy(() -> authService.signup(validSignup("Jane Doe", "jane@example.com", "98765abcde", "Str0ng!Pass")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("10-digit mobile number");
    }

    @Test
    void signup_phoneTooLong_throws() {
        assertThatThrownBy(() -> authService.signup(validSignup("Jane Doe", "jane@example.com", "987654321099", "Str0ng!Pass")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("10-digit mobile number");
    }

    @Test
    void signup_phoneWrongStartDigit_throws() {
        assertThatThrownBy(() -> authService.signup(validSignup("Jane Doe", "jane@example.com", "5876543210", "Str0ng!Pass")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("10-digit mobile number");
    }

    @Test
    void signup_phoneValid_accepted() {
        stubNoDuplicates();
        assertThatCode(() -> authService.signup(validSignup("Jane Doe", "jane@example.com", "9876543210", "Str0ng!Pass")))
                .doesNotThrowAnyException();
    }

    @Test
    void signup_passwordTooShort_throws() {
        assertThatThrownBy(() -> authService.signup(validSignup("Jane Doe", "jane@example.com", "", "Sh0rt!")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("Password must be at least 8 characters");
    }

    @Test
    void signup_passwordMissingUppercase_throws() {
        assertThatThrownBy(() -> authService.signup(validSignup("Jane Doe", "jane@example.com", "", "str0ng!pass")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("Password must be at least 8 characters");
    }

    @Test
    void signup_passwordMissingLowercase_throws() {
        assertThatThrownBy(() -> authService.signup(validSignup("Jane Doe", "jane@example.com", "", "STR0NG!PASS")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("Password must be at least 8 characters");
    }

    @Test
    void signup_passwordMissingDigit_throws() {
        assertThatThrownBy(() -> authService.signup(validSignup("Jane Doe", "jane@example.com", "", "Strong!Pass")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("Password must be at least 8 characters");
    }

    @Test
    void signup_passwordMissingSpecialChar_throws() {
        assertThatThrownBy(() -> authService.signup(validSignup("Jane Doe", "jane@example.com", "", "Str0ngPass")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("Password must be at least 8 characters");
    }

    @Test
    void signup_duplicateEmail_throws() {
        when(tenantRepository.existsBySubdomain("newshop")).thenReturn(false);
        when(userRepository.existsByEmail("jane@example.com")).thenReturn(true);

        assertThatThrownBy(() -> authService.signup(validSignup("Jane Doe", "jane@example.com", "", "Str0ng!Pass")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("email already exists");
    }

    @Test
    void signup_duplicatePhone_throws() {
        when(tenantRepository.existsBySubdomain("newshop")).thenReturn(false);
        when(userRepository.existsByEmail(anyString())).thenReturn(false);
        when(tenantRepository.existsByPhoneNumber("9876543210")).thenReturn(true);

        assertThatThrownBy(() -> authService.signup(validSignup("Jane Doe", "jane@example.com", "9876543210", "Str0ng!Pass")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("phone number already exists");
    }

    @Test
    void signup_duplicateSubdomain_throws() {
        when(tenantRepository.existsBySubdomain("newshop")).thenReturn(true);

        assertThatThrownBy(() -> authService.signup(validSignup("Jane Doe", "jane@example.com", "", "Str0ng!Pass")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("already taken");
    }
}
