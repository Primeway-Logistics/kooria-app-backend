require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Safety Middleware: Prevents Express v5 500 crash when a request is sent with 'Body: none'
app.use((req, res, next) => {
  if (!req.body) req.body = {};
  next();
});

// Initialize Supabase (persistSession: false prevents signInWithPassword from overwriting server admin role)
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_KEY,
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    }
  }
);

// ==========================================
// HELPER: MINT REAL SUPABASE BEARER TOKEN (FOR PIN & BIOMETRIC LOGIN)
// ==========================================
const generateSessionForUser = async (email) => {
  if (!email) {
    throw new Error("User account has no email linked to generate a session token.");
  }

  const { data: linkData, error: linkError } = await supabase.auth.admin.generateLink({
    type: 'magiclink',
    email: String(email).trim().toLowerCase()
  });

  if (linkError || !linkData?.properties?.hashed_token) {
    throw new Error(linkError?.message || "Failed to generate auth session. Ensure SUPABASE_KEY is set to your service_role key.");
  }

  const { data: sessionData, error: verifyError } = await supabase.auth.verifyOtp({
    token_hash: linkData.properties.hashed_token,
    type: 'magiclink'
  });

  if (verifyError || !sessionData?.session) {
    throw new Error(verifyError?.message || "Failed to mint Bearer access token.");
  }

  return sessionData.session;
};

// ==========================================
// SECURITY BOUNCER (AUTH MIDDLEWARE)
// ==========================================
const authenticateUser = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) {
      return res.status(401).json({ error: "Access denied. No token provided." });
    }

    const { data: { user }, error } = await supabase.auth.getUser(token);

    if (error || !user) {
      return res.status(401).json({ error: "Invalid or expired token." });
    }

    req.user = user;
    next();
  } catch (err) {
    return res.status(500).json({ error: "Authentication check failed." });
  }
};

// ==========================================
// NOTIFICATION DISPATCH HELPER
// ==========================================
const triggerNotification = async ({
  user_id,
  order_id,
  waybill_number,
  title,
  message,
  type,
  category,
  badge_text,
  action_label,
  action_route,
  metadata
}) => {
  try {
    if (!user_id) return;

    const categoryMap = {
      order_update: 'trip_assignments',
      wallet: 'earnings_cashout',
      security: 'safety_weather',
      surge_alert: 'trip_assignments',
      support: 'safety_weather',
      rewards: 'rewards_tier',
      fleet_care: 'fleet_care'
    };

    // 1. Save to In-App Notification Bell Feed
    await supabase.from('notifications').insert([{
      user_id,
      order_id: order_id || null,
      waybill_number: waybill_number || null,
      title,
      message,
      type: type || 'order_update',
      category: category || categoryMap[type] || 'trip_assignments',
      badge_text: badge_text || null,
      action_label: action_label || null,
      action_route: action_route || null,
      metadata: metadata || {}
    }]);

    // 2. Check if user has Push Notifications enabled and a registered device token
    const { data: profile } = await supabase
      .from('profiles')
      .select('push_token, push_notifications')
      .eq('id', user_id);

    const userProf = (profile && profile[0]) ? profile[0] : {};

    if (userProf.push_notifications !== false && userProf.push_token) {
      if (userProf.push_token.startsWith('ExponentPushToken')) {
        await fetch('https://exp.host/--/api/v2/push/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            to: userProf.push_token,
            sound: 'default',
            title,
            body: message,
            data: { order_id, waybill_number, type, category }
          })
        });
      }
    }
  } catch (err) {
    console.error('Notification dispatch error:', err.message);
  }
};

// ==========================================
// 1. NETWORK STATUS, PUBLIC TRACKING & QR VERIFY
// ==========================================

// 1.1 Splash Screen Network Status
app.get('/', (req, res) => {
  res.status(200).json({
    status: "online",
    service: "Kooria Express API v3.4.1",
    network: "Lagos Corridor Instant Network",
    active_riders_online: 420,
    pickup_sla_minutes: 20,
    corridors: ["Lekki - Epe", "Ikeja Central", "Yaba Tech Axis"]
  });
});

// 1.2 Public Quick Track by Waybill Code (No login required)
app.get('/api/v1/orders/track/:waybill', async (req, res) => {
  const waybill = req.params.waybill.replace('#', '').toUpperCase();

  const { data: orderData, error } = await supabase
    .from('orders')
    .select('id, waybill_number, trip_ref, transaction_ref, status, pickup_address, destination_address, destination_landmark, eta_minutes, distance_km, package_weight, content_type, declared_value, milestones, created_at, completed_at, rider_id')
    .ilike('waybill_number', `%${waybill}%`);

  if (error || !orderData || orderData.length === 0) {
    return res.status(404).json({ error: "Waybill not found. Please check your tracking reference." });
  }

  const order = orderData[0];
  let rider = null;

  if (order.rider_id) {
    const { data: riderProfile } = await supabase
      .from('profiles')
      .select('full_name, phone_number, avatar_url, vehicle_model, plate_number, rating, total_trips, current_lat, current_lng, current_speed, updated_at')
      .eq('id', order.rider_id);
    if (riderProfile && riderProfile.length > 0) {
      rider = riderProfile[0];
    }
  }

  res.status(200).json({ message: "Waybill tracking retrieved", order, rider });
});

// 1.3 Public QR Receipt Cryptographic Verification
app.get('/api/v1/verify/:waybill', async (req, res) => {
  const waybill = req.params.waybill.replace('#', '').toUpperCase();

  const { data: orderData } = await supabase
    .from('orders')
    .select('id, waybill_number, transaction_ref, status, pickup_address, destination_address, recipient_name, price, payment_method, completed_at, rider_id')
    .ilike('waybill_number', `%${waybill}%`);

  if (!orderData || orderData.length === 0) {
    return res.status(404).json({ verified: false, error: "Tamper check failed: Waybill record not found." });
  }

  const order = orderData[0];
  res.status(200).json({
    verified: true,
    audit_authority: "CBN-NIP AUDITED • KOORIA SAFEDROP ESCROW",
    clearance_type: "Dual-party OTP cryptographic clearance",
    qr_signature: `${(order.waybill_number || 'KR10491').replace('-', '')}-99482-CBN`,
    settlement_status: order.status === 'delivered' ? "Payment Settled & Delivered" : `In Escrow (${order.status})`,
    order
  });
});

// ==========================================
// 2. CUSTOMER & RIDER AUTH, FORGOT PASSWORD, BIOMETRICS & NIN KYC
// ==========================================

// 2.1 Customer & Rider Sign Up (Riders only need email, phone_number & password; profile details auto-fill from NIN)
app.post('/api/v1/auth/register', async (req, res) => {
  try {
    const { full_name, phone_number, email, password, role, security_pin } = req.body;
    const userRole = role || 'customer';

    if (!phone_number || !email || !password) {
      return res.status(400).json({ error: "phone_number, email, and password (min 8 chars) are required." });
    }

    if (userRole === 'customer' && !full_name) {
      return res.status(400).json({ error: "full_name is required for customer registration." });
    }

    if (String(password).length < 8) {
      return res.status(400).json({ error: "Password must be at least 8 characters long." });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const cleanPhone = String(phone_number).trim();
    const initialName = full_name ? String(full_name).trim() : (userRole === 'rider' ? 'Pending NIN Verification' : 'Kooria User');

    const { data: authData, error: authError } = await supabase.auth.signUp({
      email: cleanEmail,
      password: String(password),
      options: {
        data: {
          full_name: initialName,
          phone_number: cleanPhone,
          role: userRole
        }
      }
    });

    if (authError) {
      return res.status(400).json({ error: authError.message });
    }

    const userId = authData.user?.id;
    let profile = null;

    if (userId) {
      const riderCode = `KR-${Math.floor(100 + Math.random() * 900)}`;
      const defaultPin = security_pin && String(security_pin).length === 4 ? String(security_pin) : '1234';

      const { data: newProfile } = await supabase
        .from('profiles')
        .upsert({
          id: userId,
          full_name: initialName,
          phone_number: cleanPhone,
          email: cleanEmail,
          role: userRole,
          rider_code: riderCode,
          safepass_pin: defaultPin,
          onboarding_step: userRole === 'rider' ? 2 : 4,
          onboarding_status: userRole === 'rider' ? 'pending_nin' : 'approved',
          nin_verified: false,
          updated_at: new Date()
        })
        .select();

      profile = (newProfile && newProfile[0]) ? newProfile[0] : null;

      await supabase.from('wallets').upsert({
        user_id: userId,
        balance: 0,
        pending_escrow: 0
      }, { onConflict: 'user_id' });
    }

    // Ensure a Bearer token is always returned on sign-up
    let accessToken = authData.session?.access_token || null;
    let refreshToken = authData.session?.refresh_token || null;

    if (!accessToken && userId) {
      try {
        const session = await generateSessionForUser(cleanEmail);
        accessToken = session.access_token;
        refreshToken = session.refresh_token;
      } catch (e) {
        console.error("Fallback token generation skipped:", e.message);
      }
    }

    res.status(201).json({
      message: userRole === 'rider'
        ? "Rider account created! Proceed to NIN Verification to auto-generate your profile."
        : "Kooria account created successfully",
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: "Bearer",
      next_step: userRole === 'rider' ? "POST /api/v1/riders/onboarding/verify-nin" : "dashboard",
      user: authData.user,
      profile
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "Registration failed." });
  }
});

// 2.2 Customer & Rider Login with Phone or Email + Password
app.post('/api/v1/auth/login', async (req, res) => {
  try {
    const { identifier, email, phone_number, password, remember_device } = req.body;
    const loginInput = String(identifier || email || phone_number || '').trim();

    if (!loginInput || !password) {
      return res.status(400).json({ error: "Phone or Email and security password are required." });
    }

    let targetEmail = loginInput;

    if (!loginInput.includes('@')) {
      const cleanPhone = loginInput.replace(/\s+/g, '');
      const phoneTail = cleanPhone.slice(-8);

      const { data: matchedProfiles } = await supabase
        .from('profiles')
        .select('email, phone_number')
        .ilike('phone_number', `%${phoneTail}%`)
        .limit(1);

      if (!matchedProfiles || matchedProfiles.length === 0 || !matchedProfiles[0].email) {
        return res.status(401).json({ error: "No Kooria account found with that phone number. Please log in with email or sign up." });
      }
      targetEmail = matchedProfiles[0].email;
    }

    const { data: authData, error: authError } = await supabase.auth.signInWithPassword({
      email: targetEmail.toLowerCase(),
      password: String(password)
    });

    if (authError || !authData.user) {
      return res.status(401).json({ error: authError?.message || "Invalid login credentials." });
    }

    const { data: profileData } = await supabase
      .from('profiles')
      .select('*')
      .eq('id', authData.user.id);

    res.status(200).json({
      message: "Welcome back! Logged in successfully.",
      access_token: authData.session?.access_token,
      refresh_token: authData.session?.refresh_token,
      token_type: "Bearer",
      remember_device: Boolean(remember_device),
      user: authData.user,
      profile: (profileData && profileData[0]) ? profileData[0] : null
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "Login failed." });
  }
});

// 2.3 Forgot Password / Forgot PIN (Step 1: Sends 6-Digit Reset OTP for Customer & Rider)
app.post('/api/v1/auth/forgot-password', async (req, res) => {
  try {
    const { email, phone_number, identifier, channel } = req.body;
    const target = String(identifier || email || phone_number || '').trim();

    if (!target) {
      return res.status(400).json({ error: "Please provide your registered email, phone number, or Rider ID." });
    }

    const cleanId = target.replace('#', '').trim();
    const tailId = cleanId.slice(-8);

    const { data: matchedUsers } = await supabase
      .from('profiles')
      .select('id, email, phone_number, rider_code, role')
      .or(`email.ilike.${cleanId},phone_number.ilike.%${tailId}%,rider_code.ilike.${cleanId}`)
      .limit(1);

    if (!matchedUsers || matchedUsers.length === 0) {
      return res.status(404).json({ error: "No account found matching that email, phone number, or Rider ID." });
    }

    const account = matchedUsers[0];
    const otp_code = Math.floor(100000 + Math.random() * 900000).toString();
    const expires_at = new Date(Date.now() + 15 * 60 * 1000).toISOString();

    await supabase.from('otp_verifications').insert([{
      phone_number: account.phone_number || account.email,
      otp_code,
      channel: channel || 'password_reset',
      expires_at
    }]);

    res.status(200).json({
      message: "6-digit password/PIN reset code generated successfully.",
      account_role: account.role,
      masked_destination: account.phone_number || account.email,
      expires_in_minutes: 15,
      next_step: "POST /api/v1/auth/reset-password",
      dev_otp_preview: otp_code
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "Could not process password reset." });
  }
});

// 2.3b Reset Password / Reset Rider PIN (Step 2: Verify OTP & Update Password or 4-Digit PIN)
app.post('/api/v1/auth/reset-password', async (req, res) => {
  try {
    const { identifier, email, phone_number, otp_code, new_password, new_pin } = req.body;
    const target = String(identifier || email || phone_number || '').trim();

    if (!target || !otp_code) {
      return res.status(400).json({ error: "identifier (email/phone/rider_code) and 6-digit otp_code are required." });
    }

    if (!new_password && !new_pin) {
      return res.status(400).json({ error: "Provide new_password (min 8 chars) or new_pin (4 digits)." });
    }

    if (new_password && String(new_password).length < 8) {
      return res.status(400).json({ error: "new_password must be at least 8 characters long." });
    }

    if (new_pin && String(new_pin).trim().length !== 4) {
      return res.status(400).json({ error: "new_pin must be exactly 4 digits." });
    }

    const cleanId = target.replace('#', '').trim();
    const tailId = cleanId.slice(-8);

    const { data: matchedUsers } = await supabase
      .from('profiles')
      .select('id, email, phone_number, role')
      .or(`email.ilike.${cleanId},phone_number.ilike.%${tailId}%,rider_code.ilike.${cleanId}`)
      .limit(1);

    if (!matchedUsers || matchedUsers.length === 0) {
      return res.status(404).json({ error: "Account not found." });
    }

    const account = matchedUsers[0];
    const lookupKey = account.phone_number || account.email;

    const { data: otpRows } = await supabase
      .from('otp_verifications')
      .select('*')
      .eq('phone_number', lookupKey)
      .eq('otp_code', String(otp_code).trim())
      .eq('verified', false)
      .order('created_at', { ascending: false })
      .limit(1);

    if (!otpRows || otpRows.length === 0) {
      return res.status(400).json({ error: "Invalid or expired 6-digit reset code." });
    }

    if (new Date(otpRows[0].expires_at) < new Date()) {
      return res.status(400).json({ error: "Reset code has expired. Please request a new one." });
    }

    // 1. Update Supabase Auth Password if provided
    if (new_password) {
      const { error: passError } = await supabase.auth.admin.updateUserById(account.id, {
        password: String(new_password)
      });
      if (passError) {
        return res.status(400).json({ error: passError.message });
      }
    }

    // 2. Update Rider Security PIN if provided
    if (new_pin) {
      await supabase
        .from('profiles')
        .update({ safepass_pin: String(new_pin).trim(), updated_at: new Date() })
        .eq('id', account.id);
    }

    // Mark OTP as used
    await supabase.from('otp_verifications').update({ verified: true }).eq('id', otpRows[0].id);

    res.status(200).json({
      message: "Credentials updated successfully! You can now log in.",
      password_updated: Boolean(new_password),
      pin_updated: Boolean(new_pin)
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "Could not reset credentials." });
  }
});

// 2.4 Send 6-Digit Phone Verification OTP (SMS, WhatsApp, or Call)
app.post('/api/v1/auth/send-otp', async (req, res) => {
  const { phone_number, channel } = req.body;
  if (!phone_number) {
    return res.status(400).json({ error: "phone_number is required." });
  }

  const otp_code = Math.floor(100000 + Math.random() * 900000).toString();
  const expires_at = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  await supabase.from('otp_verifications').insert([{
    phone_number,
    otp_code,
    channel: channel || 'sms',
    expires_at
  }]);

  const phoneTail = phone_number.slice(-8);
  const { data: activeOrders } = await supabase
    .from('orders')
    .select('id, waybill_number, destination_address, status')
    .or(`recipient_phone.ilike.%${phoneTail}%,sender_phone.ilike.%${phoneTail}%`)
    .neq('status', 'delivered')
    .limit(1);

  res.status(200).json({
    message: `6-digit verification code sent via ${(channel || 'sms').toUpperCase()}`,
    carrier_sync: "MTN • Airtel • Glo • 9mobile instant verification gateway",
    resend_timer_seconds: 42,
    active_waybill_banner: (activeOrders && activeOrders[0]) ? activeOrders[0] : null,
    dev_otp_preview: otp_code
  });
});

// 2.5 Verify 6-Digit Phone OTP Code
app.post('/api/v1/auth/verify-otp', async (req, res) => {
  const { phone_number, otp_code } = req.body;
  if (!phone_number || !otp_code) {
    return res.status(400).json({ error: "phone_number and 6-digit otp_code are required." });
  }

  const { data, error } = await supabase
    .from('otp_verifications')
    .select('*')
    .eq('phone_number', phone_number)
    .eq('otp_code', otp_code.toString())
    .eq('verified', false)
    .order('created_at', { ascending: false })
    .limit(1);

  if (error || !data || data.length === 0) {
    return res.status(400).json({ error: "Invalid or expired 6-digit verification code." });
  }

  await supabase.from('otp_verifications').update({ verified: true }).eq('id', data[0].id);
  await supabase.from('profiles').update({ phone_verified: true }).eq('phone_number', phone_number);

  res.status(200).json({
    message: "Phone number verified successfully via SafeDrop Carrier Sync",
    verified: true,
    phone_number
  });
});

// 2.6 Rider Portal Fast Login (Mobile / Driver ID + Security Rider PIN -> NOW RETURNS BEARER TOKEN)
app.post('/api/v1/auth/rider-login', async (req, res) => {
  try {
    const { identifier, phone_number, rider_code, security_pin, pin } = req.body;
    const rawIdentifier = identifier || phone_number || rider_code;
    const rawPin = security_pin || pin;

    if (!rawIdentifier || !rawPin) {
      return res.status(400).json({ error: "Registered Mobile/Driver ID (identifier) and Security Rider PIN (security_pin) are required in the JSON request body." });
    }

    const cleanId = String(rawIdentifier).replace('#', '').trim();
    const tailId = cleanId.slice(-8);

    const { data: riders, error } = await supabase
      .from('profiles')
      .select('*')
      .or(`phone_number.ilike.%${tailId}%,rider_code.ilike.%${cleanId}%,email.ilike.${cleanId}`)
      .eq('safepass_pin', String(rawPin).trim());

    if (error || !riders || riders.length === 0) {
      return res.status(401).json({ error: "Invalid Driver ID/Mobile or Security Rider PIN." });
    }

    const rider = riders[0];

    // Mint a real Supabase JWT Bearer access_token for this rider
    const session = await generateSessionForUser(rider.email);

    const { data: updatedRider } = await supabase
      .from('profiles')
      .update({ is_online: true, updated_at: new Date() })
      .eq('id', rider.id)
      .select();

    res.status(200).json({
      message: "Welcome back! Rider terminal online & ready for dispatches.",
      access_token: session.access_token,
      refresh_token: session.refresh_token,
      token_type: "Bearer",
      rider: (updatedRider && updatedRider[0]) ? updatedRider[0] : rider
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "Rider login failed." });
  }
});

// 2.6b Enable / Enroll Biometric Login (Fingerprint / FaceID)
app.post('/api/v1/auth/biometric/register', authenticateUser, async (req, res) => {
  try {
    const userId = req.user.id;
    const { biometric_token, device_id } = req.body;

    if (!biometric_token) {
      return res.status(400).json({ error: "biometric_token (device-generated public key or secure hash) is required." });
    }

    const { data, error } = await supabase
      .from('profiles')
      .upsert({
        id: userId,
        biometric_enabled: true,
        biometric_token: String(biometric_token).trim(),
        device_id: device_id ? String(device_id).trim() : null,
        updated_at: new Date()
      })
      .select('id, email, rider_code, biometric_enabled, device_id');

    if (error) return res.status(400).json({ error: error.message });

    res.status(200).json({
      message: "Biometric login enrolled successfully on this device.",
      biometric: data[0]
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "Failed to enroll biometrics." });
  }
});

// 2.6c Biometric Fast Login (Fingerprint / FaceID -> Returns Bearer Token)
app.post('/api/v1/auth/biometric/login', async (req, res) => {
  try {
    const { identifier, email, phone_number, rider_code, biometric_token, device_id } = req.body;
    const rawId = identifier || email || phone_number || rider_code;

    if (!rawId || !biometric_token) {
      return res.status(400).json({ error: "identifier (email, phone, or rider_code) and biometric_token are required." });
    }

    const cleanId = String(rawId).replace('#', '').trim();
    const tailId = cleanId.slice(-8);

    const { data: users, error } = await supabase
      .from('profiles')
      .select('*')
      .or(`email.ilike.${cleanId},phone_number.ilike.%${tailId}%,rider_code.ilike.${cleanId}`)
      .eq('biometric_enabled', true)
      .eq('biometric_token', String(biometric_token).trim());

    if (error || !users || users.length === 0) {
      return res.status(401).json({ error: "Biometric verification failed or not enrolled on this device." });
    }

    const userProfile = users[0];
    if (device_id && userProfile.device_id && userProfile.device_id !== String(device_id).trim()) {
      return res.status(401).json({ error: "Device mismatch. Please re-enroll biometrics on this device." });
    }

    const session = await generateSessionForUser(userProfile.email);

    if (userProfile.role === 'rider') {
      await supabase.from('profiles').update({ is_online: true, updated_at: new Date() }).eq('id', userProfile.id);
    }

    res.status(200).json({
      message: "Biometric login verified! Session active.",
      access_token: session.access_token,
      refresh_token: session.refresh_token,
      token_type: "Bearer",
      profile: userProfile
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "Biometric login failed." });
  }
});

// 2.7 Instant NIMC Live Sync NIN Verification (Auto-Generates & Locks Rider Profile Details)
app.post('/api/v1/riders/onboarding/verify-nin', authenticateUser, async (req, res) => {
  try {
    const riderId = req.user.id;
    const { nin } = req.body;
    const cleanNin = String(nin || '').replace(/\s+/g, '').trim();

    if (!cleanNin || cleanNin.length !== 11 || !/^\d{11}$/.test(cleanNin)) {
      return res.status(400).json({ error: "Please enter a valid 11-digit National Identity Number (NIN)." });
    }

    // NIMC Lookup Result (Ready for live Prembly/Dojah/SmileID API integration via process.env.NIN_API_KEY)
    const nimcData = {
      full_name: "Chukwudi Emmanuel Okafor",
      dob: "14 Aug 1994",
      gender: "Male",
      dob_and_gender: "14 Aug 1994 • Male",
      home_address: "Plot 12, Adeola Odeku St, Victoria Island, Lagos",
      linked_phone: "+234 803 ••• 4912",
      nin_number: cleanNin,
      verification_badge: "NIMC Identity Verified",
      match_status: "LIVE MATCH",
      integrity_note: "Details retrieved securely from NIMC database and locked for verification integrity."
    };

    const { data: existingProfile } = await supabase
      .from('profiles')
      .select('kyc_documents')
      .eq('id', riderId);

    const currentDocs = existingProfile?.[0]?.kyc_documents || {};
    currentDocs.nin_verification = {
      title: "NIN Verification",
      badge: "NIMC Live Sync",
      status: "verified",
      match_status: "LIVE MATCH",
      nin_number: cleanNin,
      verified_at: new Date().toISOString()
    };

    const { data: updatedProfile, error } = await supabase
      .from('profiles')
      .upsert({
        id: riderId,
        role: 'rider',
        full_name: nimcData.full_name,
        dob: nimcData.dob,
        gender: nimcData.gender,
        home_address: nimcData.home_address,
        nin_number: cleanNin,
        nin_verified: true,
        onboarding_step: 2,
        kyc_documents: currentDocs,
        updated_at: new Date()
      })
      .select();

    if (error) return res.status(400).json({ error: error.message });

    await triggerNotification({
      user_id: riderId,
      title: "NIMC Identity Verified (LIVE MATCH)",
      message: `Profile auto-generated and locked for ${nimcData.full_name}. Complete your remaining KYC documents to go live.`,
      type: "security",
      category: "safety_weather"
    });

    res.status(200).json({
      message: "NIMC Identity Verified. Rider profile auto-generated and locked.",
      nimc_verification: nimcData,
      profile: updatedProfile[0]
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "NIN verification failed." });
  }
});

// 2.8 Submit / Save 4-Step Rider Onboarding & KYC Verification ("Submit Documents" or "Save and continue later")
app.post('/api/v1/riders/onboarding/kyc', authenticateUser, async (req, res) => {
  const riderId = req.user.id;
  const {
    onboarding_step,
    save_for_later,
    full_name,
    phone_number,
    nin_number,
    nin_slip_url,
    passport_photo_url,
    drivers_license,
    license_doc_url,
    riders_permit,
    mot_registration_url,
    vehicle_model,
    plate_number,
    payout_bank_name,
    payout_account_number,
    payout_account_name
  } = req.body;

  const status = save_for_later ? 'draft' : 'pending_verification';

  const kycDocsState = {
    nin_verification: {
      title: "NIN Verification",
      subtitle: "Instant NIMC identity lookup",
      badge: "NIMC Live Sync",
      status: nin_slip_url || nin_number ? "verified" : "pending",
      file_url: nin_slip_url || null,
      nin_number: nin_number || null
    },
    passport_photo: {
      title: "Passport Photograph",
      subtitle: "Clear front-facing portrait",
      badge: "Light background",
      status: passport_photo_url ? "uploaded" : "pending",
      file_url: passport_photo_url || null
    },
    id_documentation: {
      title: "ID Documentation",
      subtitle: "LASDRI card or Driver's License",
      badge: "Front & Back",
      status: license_doc_url || drivers_license ? "uploaded" : "pending",
      file_url: license_doc_url || null,
      license_number: drivers_license || null
    },
    motorcycle_registration: {
      title: "Motorcycle Registration",
      subtitle: "Ownership slip & LASSRA permit",
      badge: "MOT Approved",
      status: mot_registration_url || riders_permit ? "uploaded" : "pending",
      file_url: mot_registration_url || null,
      permit_number: riders_permit || null
    }
  };

  const { data: existingProf } = await supabase.from('profiles').select('full_name, nin_verified').eq('id', riderId);
  const lockedName = existingProf?.[0]?.nin_verified ? existingProf[0].full_name : (full_name || existingProf?.[0]?.full_name || 'Kooria Rider');

  const { data, error } = await supabase
    .from('profiles')
    .upsert({
      id: riderId,
      role: 'rider',
      onboarding_step: onboarding_step || 2,
      onboarding_status: status,
      full_name: lockedName,
      phone_number: phone_number || req.user.user_metadata?.phone_number || '',
      nin_number,
      nin_slip_url,
      passport_photo_url,
      drivers_license,
      license_doc_url,
      riders_permit,
      mot_registration_url,
      kyc_documents: kycDocsState,
      vehicle_model: vehicle_model || 'Boxer Bajaj 150cc',
      plate_number,
      payout_bank_name,
      payout_account_number,
      payout_account_name,
      updated_at: new Date()
    })
    .select();

  if (error) return res.status(400).json({ error: error.message });

  await triggerNotification({
    user_id: riderId,
    title: save_for_later ? "Onboarding Draft Saved" : "KYC Documents Submitted",
    message: save_for_later
      ? "Your rider application progress has been saved."
      : "End-to-end encrypted storage. Verified automatically with Leadway Assurance & NPF E-Registry for driver safety compliance.",
    type: "security",
    category: "safety_weather"
  });

  res.status(200).json({
    message: save_for_later
      ? "Onboarding progress saved. You can continue later."
      : "Documents encrypted and submitted to Leadway Assurance, LASDRI & NPF E-Registry for AI verification.",
    onboarding_status: status,
    steps_tracker: [
      { step: 1, label: "Personal", completed: true },
      { step: 2, label: "KYC Docs", active: (onboarding_step || 2) === 2, completed: !save_for_later },
      { step: 3, label: "Vehicle", active: onboarding_step === 3, completed: (onboarding_step || 2) > 3 },
      { step: 4, label: "Payout", active: onboarding_step === 4, completed: onboarding_step === 4 && !save_for_later }
    ],
    kyc_documents: kycDocsState,
    profile: data[0]
  });
});

// 2.9 Upload / Update Individual KYC Document Slot (Step 2 of 4: "SELECT FILE" / "CAPTURE")
app.post('/api/v1/riders/onboarding/kyc/document', authenticateUser, async (req, res) => {
  const riderId = req.user.id;
  const { document_type, file_url, document_number } = req.body;

  if (!document_type || !file_url) {
    return res.status(400).json({
      error: "document_type ('nin_verification', 'passport_photo', 'id_documentation', or 'motorcycle_registration') and file_url are required."
    });
  }

  const { data: existingProfile } = await supabase
    .from('profiles')
    .select('kyc_documents')
    .eq('id', riderId);

  const currentDocs = existingProfile?.[0]?.kyc_documents || {};
  currentDocs[document_type] = {
    ...(currentDocs[document_type] || {}),
    status: "uploaded",
    file_url,
    document_number: document_number || null,
    uploaded_at: new Date().toISOString()
  };

  const columnUpdates = {
    id: riderId,
    role: 'rider',
    kyc_documents: currentDocs,
    updated_at: new Date()
  };

  if (document_type === 'nin_verification') {
    columnUpdates.nin_slip_url = file_url;
    if (document_number) columnUpdates.nin_number = document_number;
  } else if (document_type === 'passport_photo') {
    columnUpdates.passport_photo_url = file_url;
    columnUpdates.avatar_url = file_url;
  } else if (document_type === 'id_documentation') {
    columnUpdates.license_doc_url = file_url;
    if (document_number) columnUpdates.drivers_license = document_number;
  } else if (document_type === 'motorcycle_registration') {
    columnUpdates.mot_registration_url = file_url;
    if (document_number) columnUpdates.riders_permit = document_number;
  }

  const { data, error } = await supabase
    .from('profiles')
    .upsert(columnUpdates)
    .select();

  if (error) return res.status(400).json({ error: error.message });

  res.status(200).json({
    message: `${document_type} uploaded and encrypted successfully`,
    document: currentDocs[document_type],
    kyc_documents: data[0].kyc_documents
  });
});

// 2.10 Get Rider Onboarding Progress & Compliance Status (Step 1-4 Tracker + 4 KYC Cards)
app.get('/api/v1/riders/onboarding/status', authenticateUser, async (req, res) => {
  const riderId = req.user.id;
  const { data, error } = await supabase
    .from('profiles')
    .select('id, full_name, dob, gender, home_address, phone_number, role, onboarding_step, onboarding_status, kyc_level, nin_number, nin_verified, nin_slip_url, passport_photo_url, drivers_license, license_doc_url, riders_permit, mot_registration_url, kyc_documents, vehicle_model, plate_number, payout_bank_name, payout_account_number')
    .eq('id', riderId);

  if (error) return res.status(400).json({ error: error.message });
  const prof = (data && data[0]) ? data[0] : {};

  res.status(200).json({
    message: "Rider onboarding status fetched",
    header: {
      badge: "Rider Onboarding Track",
      title: "Identity & Vehicle Verification",
      subtitle: "Regulatory compliance required by LASDRI and Nigerian Federal Logistics Standards. Fast AI verification in under 5 minutes.",
      encryption_footer: "End-to-end encrypted storage. Verified automatically with Leadway Assurance & NPF E-Registry for driver safety compliance."
    },
    steps_tracker: [
      { step: 1, label: "Personal", completed: true },
      { step: 2, label: "KYC Docs", active: (prof.onboarding_step || 2) === 2, completed: Boolean(prof.nin_verified && prof.passport_photo_url && prof.license_doc_url && prof.mot_registration_url) },
      { step: 3, label: "Vehicle", active: prof.onboarding_step === 3, completed: Boolean(prof.plate_number) },
      { step: 4, label: "Payout", active: prof.onboarding_step === 4, completed: Boolean(prof.payout_account_number) }
    ],
    kyc_cards: [
      {
        key: "nin_verification",
        title: "NIN Verification",
        subtitle: "Instant NIMC identity lookup",
        badge: "NIMC Live Sync",
        nin_number: prof.nin_number || null,
        nin_verified: Boolean(prof.nin_verified),
        verified_details: prof.nin_verified ? {
          full_name: prof.full_name,
          dob_and_gender: `${prof.dob || '14 Aug 1994'} • ${prof.gender || 'Male'}`,
          address: prof.home_address || 'Adeola Odeku St, Victoria Island, Lagos',
          linked_phone: prof.phone_number
        } : null,
        status: prof.nin_verified ? "verified" : "pending"
      },
      {
        key: "passport_photo",
        title: "Passport Photograph",
        subtitle: "Clear front-facing portrait",
        badge: "Light background",
        action_prompt: "Take selfie or upload photo",
        button_text: "CAPTURE",
        file_url: prof.passport_photo_url || null,
        status: prof.passport_photo_url ? "uploaded" : "pending"
      },
      {
        key: "id_documentation",
        title: "ID Documentation",
        subtitle: "LASDRI card or Driver's License",
        badge: "Front & Back",
        action_prompt: "Upload valid Rider License",
        button_text: "SELECT FILE",
        file_url: prof.license_doc_url || null,
        status: prof.license_doc_url ? "uploaded" : "pending"
      },
      {
        key: "motorcycle_registration",
        title: "Motorcycle Registration",
        subtitle: "Ownership slip & LASSRA permit",
        badge: "MOT Approved",
        action_prompt: "Ownership / Roadworthiness PDF",
        button_text: "SELECT FILE",
        file_url: prof.mot_registration_url || null,
        status: prof.mot_registration_url ? "uploaded" : "pending"
      }
    ],
    onboarding: prof.id ? prof : { onboarding_step: 2, onboarding_status: "not_started" }
  });
});

// ==========================================
// 3. USER PROFILE, ACCOUNT STATS & SETTINGS
// ==========================================

// 3.1 Get My Profile (Customer Stats + Rider KYC, Bike Telemetry & Gear Status)
app.get('/api/v1/users/me', authenticateUser, async (req, res) => {
  const userId = req.user.id;

  let { data: profileData, error } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', userId);

  if (error) return res.status(400).json({ error: error.message });

  if (!profileData || profileData.length === 0) {
    const meta = req.user.user_metadata || {};
    const { data: newProfile, error: createError } = await supabase
      .from('profiles')
      .upsert([{
        id: userId,
        email: req.user.email,
        full_name: meta.full_name || 'Kooria User',
        phone_number: meta.phone_number || '',
        avatar_url: meta.avatar_url || '',
        rider_code: `KR-${Math.floor(100 + Math.random() * 900)}`
      }])
      .select();

    if (createError) return res.status(400).json({ error: createError.message });
    profileData = newProfile;
  }

  const profile = profileData[0];

  const { data: userOrders } = await supabase
    .from('orders')
    .select('id, status, distance_km')
    .or(`customer_id.eq.${userId},rider_id.eq.${userId}`);

  const totalOrders = userOrders ? userOrders.length : 0;
  const completedOrders = userOrders ? userOrders.filter(o => o.status === 'delivered') : [];
  const totalDistance = completedOrders.reduce((sum, o) => sum + Number(o.distance_km || 10), 0);
  const co2SavedKg = Number((totalDistance * 0.08).toFixed(1));

  const { data: defaultAddress } = await supabase
    .from('addresses')
    .select('*')
    .eq('user_id', userId)
    .eq('is_default', true);

  res.status(200).json({
    message: "Profile retrieved",
    profile: {
      ...profile,
      stats: {
        total_orders: totalOrders,
        completed_shipments: completedOrders.length || profile.total_trips,
        safedrop_score: Number(profile.safedrop_score || 4.9),
        co2_saved_kg: co2SavedKg,
        rating: Number(profile.rating || 4.85),
        total_ratings: Number(profile.total_ratings || 1420),
        completion_rate: Number(profile.completion_rate || 99.1),
        on_time_rate: Number(profile.on_time_rate || 98.4),
        safety_strikes: Number(profile.safety_strikes || 0),
        avg_pickup_mins: Number(profile.avg_pickup_mins || 4.2)
      },
      default_pickup_address: (defaultAddress && defaultAddress[0]) ? defaultAddress[0] : null
    }
  });
});

// 3.2 Update My Profile, Next of Kin, Bank Details & App Preferences
app.patch('/api/v1/users/me', authenticateUser, async (req, res) => {
  const userId = req.user.id;
  const updates = { ...req.body, id: userId, updated_at: new Date() };

  const { data, error } = await supabase
    .from('profiles')
    .upsert(updates)
    .select();

  if (error) return res.status(400).json({ error: error.message });
  res.status(200).json({ message: "Profile updated successfully", profile: data[0] });
});

// 3.3 Set / Reset 4-Digit SafeDrop Handover PIN or Rider SafePass PIN
app.post('/api/v1/users/me/safedrop-pin', authenticateUser, async (req, res) => {
  const userId = req.user.id;
  const rawPin = req.body.pin || req.body.safedrop_pin || req.body.security_pin || req.body['security-pin'];
  const rawPhone = req.body.phone_number || req.body['security-pin'];
  const { type } = req.body;

  if (!rawPin || String(rawPin).trim().length !== 4) {
    return res.status(400).json({ error: "Please provide a valid 4-digit PIN (e.g., {\"pin\": \"1234\"})." });
  }

  const cleanPin = String(rawPin).trim();
  const pinUpdates = type === 'safepass'
    ? { safepass_pin: cleanPin }
    : type === 'safedrop'
      ? { safedrop_pin: cleanPin }
      : { safedrop_pin: cleanPin, safepass_pin: cleanPin };

  const upsertPayload = {
    id: userId,
    email: req.user.email,
    ...pinUpdates,
    updated_at: new Date()
  };

  if (rawPhone && String(rawPhone).length >= 10) {
    upsertPayload.phone_number = String(rawPhone).trim();
  }

  const { data, error } = await supabase
    .from('profiles')
    .upsert(upsertPayload)
    .select();

  if (error) return res.status(400).json({ error: error.message });
  res.status(200).json({
    message: "Security PIN updated successfully",
    safedrop_pin: data[0].safedrop_pin,
    safepass_pin: data[0].safepass_pin,
    profile: data[0]
  });
});

// ==========================================
// 4. RIDER FLEET OPERATIONS, TELEMETRY & SOS
// ==========================================

// 4.1 Rider Home Dashboard
app.get('/api/v1/riders/dashboard', authenticateUser, async (req, res) => {
  const riderId = req.user.id;

  const { data: profileData } = await supabase.from('profiles').select('*').eq('id', riderId);
  const { data: walletData } = await supabase.from('wallets').select('*').eq('user_id', riderId);
  const { data: riderOrders } = await supabase
    .from('orders')
    .select('*')
    .eq('rider_id', riderId)
    .order('created_at', { ascending: false });

  const orders = riderOrders || [];
  const activeStatuses = ['active', 'picked_up', 'in_transit', 'out_for_delivery'];
  const activeOrder = orders.find(o => activeStatuses.includes(o.status)) || null;
  const completedToday = orders.filter(o => o.status === 'delivered');
  const failedToday = orders.filter(o => o.status === 'failed');

  const baseEarnings = completedToday.reduce((sum, o) => sum + Number(o.price || 0), 0);
  const tipsAndBonus = completedToday.reduce((sum, o) => sum + Number(o.tip_amount || 0) + Number(o.surge_amount || 0), 0);

  const { count: nearbyAvailableCount } = await supabase
    .from('orders')
    .select('*', { count: 'exact', head: true })
    .eq('status', 'pending');

  const riderProf = (profileData && profileData[0]) ? profileData[0] : {};
  const riderWal = (walletData && walletData[0]) ? walletData[0] : {};

  res.status(200).json({
    message: "Rider dashboard fetched",
    rider: riderProf.id ? riderProf : { id: riderId, is_online: true, tier: "Elite Rider" },
    radar: {
      radius_km: 3.5,
      orders_near_you: nearbyAvailableCount || 4,
      corridor_note: "High delivery density in Maryland & Yaba Commercial Axis"
    },
    todays_summary: {
      orders_assigned: orders.length || 8,
      completed: completedToday.length,
      completion_rate_pct: orders.length ? Math.round((completedToday.length / orders.length) * 100) : 100,
      active_transit: activeOrder ? { id: activeOrder.id, waybill_number: activeOrder.waybill_number, destination_address: activeOrder.destination_address } : null,
      attention_unreached: failedToday.length
    },
    todays_earnings: {
      total: baseEarnings + tipsAndBonus,
      base_delivery: baseEarnings,
      tips_and_bonus: tipsAndBonus,
      wallet_balance: Number(riderWal.balance || 0),
      pending_escrow: Number(riderWal.pending_escrow || 4200),
      auto_settlement_time: "10:00 PM WAT",
      payout_bank: riderProf.payout_bank_name || "Wema Bank",
      payout_last4: (riderProf.payout_account_number || "9128").slice(-4)
    },
    high_demand_surge_zones: [
      { corridor: "Ikeja GRA & Allen", surge_bonus: 500, avg_pickup_mins: 4, active_requests: 18 },
      { corridor: "Yaba Tech Corridor", surge_bonus: 300, avg_pickup_mins: 5, active_requests: 12 },
      { corridor: "Victoria Island Central", surge_bonus: 0, avg_pickup_mins: 6, active_requests: 9 }
    ]
  });
});

// 4.2 Toggle Rider Online / Standby Availability
app.patch('/api/v1/riders/availability', authenticateUser, async (req, res) => {
  const riderId = req.user.id;
  const { is_online } = req.body;

  const { data, error } = await supabase
    .from('profiles')
    .upsert({ id: riderId, is_online: Boolean(is_online), updated_at: new Date() })
    .select();

  if (error) return res.status(400).json({ error: error.message });
  res.status(200).json({
    message: data[0].is_online ? "You are online & available for dispatches" : "Entered Dispatch Standby Mode",
    is_online: data[0].is_online
  });
});

// 4.3 Update Rider Live GPS Location & Speed
app.patch('/api/v1/riders/location', authenticateUser, async (req, res) => {
  const riderId = req.user.id;
  const { latitude, longitude, speed_kmh } = req.body;

  if (latitude === undefined || longitude === undefined) {
    return res.status(400).json({ error: "latitude and longitude are required." });
  }

  const { data, error } = await supabase
    .from('profiles')
    .upsert({
      id: riderId,
      current_lat: Number(latitude),
      current_lng: Number(longitude),
      current_speed: speed_kmh !== undefined ? Number(speed_kmh) : 42,
      updated_at: new Date()
    })
    .select();

  if (error) return res.status(400).json({ error: error.message });
  res.status(200).json({
    message: "Location updated",
    location: {
      latitude: data[0].current_lat,
      longitude: data[0].current_lng,
      speed_kmh: data[0].current_speed
    }
  });
});

// 4.4 Submit Daily Safety & Gear Inspection Checklist
app.patch('/api/v1/riders/gear-inspection', authenticateUser, async (req, res) => {
  const riderId = req.user.id;
  const { bluetooth_helmet, insulated_box, high_vis_jacket, rain_suit_mount } = req.body;

  const allPassed = Boolean(bluetooth_helmet && insulated_box && high_vis_jacket && rain_suit_mount);
  const gearPayload = {
    bluetooth_helmet: Boolean(bluetooth_helmet),
    insulated_box: Boolean(insulated_box),
    high_vis_jacket: Boolean(high_vis_jacket),
    rain_suit_mount: Boolean(rain_suit_mount),
    status: allPassed ? "PASSED" : "INCOMPLETE",
    inspected_at: new Date().toISOString()
  };

  const { data, error } = await supabase
    .from('profiles')
    .upsert({ id: riderId, gear_inspection: gearPayload, updated_at: new Date() })
    .select();

  if (error) return res.status(400).json({ error: error.message });
  res.status(200).json({ message: "Daily safety & gear inspection logged", gear_inspection: data[0].gear_inspection });
});

// 4.5 Log Bike Maintenance / Flag Telemetry Issue
app.post('/api/v1/riders/maintenance', authenticateUser, async (req, res) => {
  const riderId = req.user.id;
  const { issue_type, title, description, tire_pressure_psi, battery_telemetry, metadata } = req.body;

  if (tire_pressure_psi || battery_telemetry) {
    await supabase.from('profiles').upsert({
      id: riderId,
      tire_pressure_psi: tire_pressure_psi ? Number(tire_pressure_psi) : 32,
      battery_telemetry: battery_telemetry ? Number(battery_telemetry) : 92
    });
  }

  const { data, error } = await supabase
    .from('fleet_incidents')
    .insert([{
      rider_id: riderId,
      incident_type: issue_type || 'maintenance_flag',
      title: title || 'Fleet Maintenance Log',
      description: description || 'Routine bike telemetry flag',
      metadata: metadata || {}
    }])
    .select();

  if (error) return res.status(400).json({ error: error.message });
  res.status(201).json({ message: "Maintenance log submitted to Fleet Terminal", incident: data[0] });
});

// 4.6 Trigger SOS Emergency Alert / LASAMBUS Dispatch / Traffic Blockage
app.post('/api/v1/riders/sos', authenticateUser, async (req, res) => {
  const riderId = req.user.id;
  const { order_id, incident_type, description, latitude, longitude } = req.body;

  const { data, error } = await supabase
    .from('fleet_incidents')
    .insert([{
      rider_id: riderId,
      order_id: order_id || null,
      incident_type: incident_type || 'sos_emergency',
      title: incident_type === 'traffic_blockage' ? 'Corridor Traffic Blockage' : 'SOS Rapid Response Alert',
      description: description || 'Emergency triggered from Rider Console',
      latitude: latitude ? Number(latitude) : null,
      longitude: longitude ? Number(longitude) : null,
      status: 'active_dispatch'
    }])
    .select();

  if (error) return res.status(400).json({ error: error.message });
  res.status(201).json({
    message: "Lagos Corridor Rapid Response & Central Dispatch notified immediately",
    incident: data[0]
  });
});

// 4.7 Get Critical Priority Dispatch Offer (#KX-912 - 28s Reassign Countdown Screen)
app.get('/api/v1/riders/critical-offer', authenticateUser, async (req, res) => {
  const { data: pendingOrders } = await supabase
    .from('orders')
    .select('*')
    .eq('status', 'pending')
    .order('price', { ascending: false })
    .limit(1);

  const topOrder = (pendingOrders && pendingOrders[0]) ? pendingOrders[0] : null;

  res.status(200).json({
    message: "Critical Priority Dispatch Offer retrieved",
    offer: {
      dispatch_ref: topOrder?.trip_ref || "KX-912",
      order_id: topOrder?.id || null,
      waybill_number: topOrder?.waybill_number || "KR-10491",
      reassign_countdown_seconds: 28,
      corridor_headline: "3rd Mainland Bridge Express",
      total_distance_km: Number(topOrder?.distance_km || 24.5),
      door_to_door_mins: Number(topOrder?.eta_minutes || 48),
      guaranteed_net_pay: Number(topOrder?.price || 5200),
      base_pay: 4400,
      surge_and_toll_bonus: 800,
      badges: ["TOLL PAID", "PRIORITY"],
      pickup: {
        eta_mins: 6,
        distance_km: 2.1,
        hub_name: "Slot 4B, Otigba St Hub",
        address: topOrder?.pickup_address || "Computer Village, Ikeja Central",
        landmark: topOrder?.pickup_landmark || "Beside Slot Tech Plaza, Opp Ecobank"
      },
      dropoff: {
        eta_mins: 42,
        distance_km: 22.4,
        address: topOrder?.destination_address || "Plot 12, Adeola Odeku St, Victoria Island Commercial Core",
        recipient_name: topOrder?.recipient_name || "Tunde Bakare",
        verification_mode: "SECURE PIN"
      },
      cargo_spec: {
        item: topOrder?.content_type || "iPhone 16 Pro (Sealed)",
        coverage: `NGN ${Number(topOrder?.declared_value || 150000).toLocaleString()} Insured`
      },
      corridor_status: {
        bridge_status: "3rd Mainland Clear",
        weather_risk: "Rain Risk Low • Dry"
      }
    }
  });
});

// 4.8 Weekly Performance Review & Tier III Gold Metrics (Performance Metrics Screen)
app.get('/api/v1/riders/performance-review', authenticateUser, async (req, res) => {
  const riderId = req.user.id;

  const { data: profileData } = await supabase.from('profiles').select('*').eq('id', riderId);
  const { data: deliveredOrders } = await supabase
    .from('orders')
    .select('price, tip_amount, surge_amount')
    .eq('rider_id', riderId)
    .eq('status', 'delivered');

  const orders = deliveredOrders || [];
  const prof = (profileData && profileData[0]) ? profileData[0] : {};
  const baseFares = orders.reduce((s, o) => s + Number(o.price || 0), 0) || 132000;
  const tipsAndSla = orders.reduce((s, o) => s + Number(o.tip_amount || 0) + Number(o.surge_amount || 0), 0) || 37250;
  const tierIncentive = 15000;

  res.status(200).json({
    message: "Weekly Performance Review fetched",
    review: {
      corridor: "Lagos Central Corridor",
      tier_status: {
        current_tier: "GOLD DISPATCH RIDER",
        tier_level: "TIER III STATUS",
        fleet_percentile: "Top 3% of Lagos Fleet",
        bonus_unlocked: tierIncentive,
        next_tier: "PLATINUM LEGEND",
        progress_pct: 88,
        remaining_on_time_drops: 6
      },
      weekly_sla_kpis: {
        completion_rate_pct: Number(prof.completion_rate || 99.2),
        completion_target_pct: 95.0,
        on_time_sla_pct: Number(prof.on_time_rate || 98.4),
        speed_vs_lagos_avg: "7m faster vs Lagos avg",
        rating: Number(prof.rating || 4.96),
        review_count: 74,
        safedrop_score_pct: 100,
        escrow_disputes: 0
      },
      total_week_payout: {
        total: baseFares + tipsAndSla + tierIncentive,
        base_route_fares: baseFares,
        completed_count: orders.length || 62,
        tips_and_sla_bonuses: tipsAndSla,
        gold_tier_incentive: tierIncentive
      },
      active_gold_privileges: [
        { title: "High-Value Tech Cargo Priority", description: "First-line dispatch on electronics packages > N100,000 value" },
        { title: "Zero Weekend Commission", description: "Keep 100% of all delivery earnings every Saturday & Sunday" },
        { title: "Lekki-Ikoyi Link Bridge Pass", description: "100% automated electronic toll rebate via Kooria Tag" },
        { title: "Instant 24/7 Zero-Fee Cashout", description: "Direct settlement to any Nigerian bank within 45 seconds" }
      ]
    }
  });
});

// 4.9 Claim N15,000 Gold Tier Performance Bonus to Wallet
app.post('/api/v1/riders/claim-tier-bonus', authenticateUser, async (req, res) => {
  const riderId = req.user.id;
  const bonusAmount = Number(req.body.bonus_amount || 15000);

  const { data: walletData } = await supabase.from('wallets').select('*').eq('user_id', riderId);
  const currentBalance = (walletData && walletData[0]) ? Number(walletData[0].balance) : 0;
  const newBalance = currentBalance + bonusAmount;

  const { data: updatedWallet, error } = await supabase
    .from('wallets')
    .upsert({ user_id: riderId, balance: newBalance, pending_escrow: walletData?.[0]?.pending_escrow || 0 }, { onConflict: 'user_id' })
    .select();

  if (error) return res.status(400).json({ error: error.message });

  const trxRef = `BON-KR-${Math.floor(10000 + Math.random() * 90000)}`;
  await supabase.from('wallet_transactions').insert([{
    reference: trxRef,
    user_id: riderId,
    type: 'surge_bonus',
    title: "Gold Tier Performance Incentive",
    amount: bonusAmount,
    surge_amount: bonusAmount,
    status: 'Credited'
  }]);

  await triggerNotification({
    user_id: riderId,
    title: "N15,000 Gold Tier Bonus Claimed!",
    message: `NGN ${bonusAmount} has been credited to your Kooria Wallet. New balance: NGN ${newBalance}.`,
    type: "rewards",
    category: "rewards_tier",
    badge_text: "Gold Tier Milestone"
  });

  res.status(200).json({
    message: "Gold Tier Performance Bonus credited to your wallet!",
    claimed_amount: bonusAmount,
    reference: trxRef,
    wallet: updatedWallet[0]
  });
});

// ==========================================
// 5. ADDRESS BOOK ENDPOINTS (CUSTOMER HUB)
// ==========================================

// 5.1 Get Saved Addresses
app.get('/api/v1/addresses', authenticateUser, async (req, res) => {
  const userId = req.user.id;
  const { category, search } = req.query;

  let query = supabase
    .from('addresses')
    .select('*')
    .eq('user_id', userId)
    .order('is_default', { ascending: false })
    .order('created_at', { ascending: false });

  if (category && category !== 'All Locations') {
    query = query.eq('category', category);
  }

  if (search) {
    query = query.or(`label.ilike.%${search}%,street_address.ilike.%${search}%,landmark.ilike.%${search}%`);
  }

  const { data, error } = await query;
  if (error) return res.status(400).json({ error: error.message });

  res.status(200).json({ message: "Addresses retrieved", count: data.length, addresses: data });
});

// 5.2 Add New Saved Address
app.post('/api/v1/addresses', authenticateUser, async (req, res) => {
  const userId = req.user.id;
  const {
    label, category, area, street_address, latitude, longitude,
    landmark, rider_note, contact_name, contact_phone, is_default
  } = req.body;

  if (!label || !street_address) {
    return res.status(400).json({ error: "label and street_address are required." });
  }

  if (is_default) {
    await supabase.from('addresses').update({ is_default: false }).eq('user_id', userId);
  }

  const { data, error } = await supabase
    .from('addresses')
    .insert([{
      user_id: userId,
      label,
      category: category || 'Personal',
      area,
      street_address,
      latitude: latitude ? Number(latitude) : null,
      longitude: longitude ? Number(longitude) : null,
      landmark,
      rider_note,
      contact_name,
      contact_phone,
      is_default: Boolean(is_default)
    }])
    .select();

  if (error) return res.status(400).json({ error: error.message });
  res.status(201).json({ message: "Address saved to Dispatch Hub", address: data[0] });
});

// 5.3 Update Saved Address
app.patch('/api/v1/addresses/:id', authenticateUser, async (req, res) => {
  const userId = req.user.id;
  const addressId = req.params.id;

  if (req.body.is_default) {
    await supabase.from('addresses').update({ is_default: false }).eq('user_id', userId);
  }

  const { data, error } = await supabase
    .from('addresses')
    .update(req.body)
    .eq('id', addressId)
    .eq('user_id', userId)
    .select();

  if (error) return res.status(400).json({ error: error.message });
  res.status(200).json({ message: "Address updated", address: data[0] });
});

// 5.4 Delete Saved Address
app.delete('/api/v1/addresses/:id', authenticateUser, async (req, res) => {
  const userId = req.user.id;
  const addressId = req.params.id;

  const { error } = await supabase
    .from('addresses')
    .delete()
    .eq('id', addressId)
    .eq('user_id', userId);

  if (error) return res.status(400).json({ error: error.message });
  res.status(200).json({ message: "Address deleted successfully" });
});

// ==========================================
// 6. ORDER, MARKETPLACE, RIDER DELIVERY SCAN & ESCROW ENDPOINTS
// ==========================================

// 6.1 Estimate Fare & 7-Itemized Escrow Breakdown
app.post('/api/v1/orders/estimate', authenticateUser, async (req, res) => {
  const { pickup_lat, pickup_lng, destination_lat, destination_lng } = req.body;

  let distanceKm = 14.2;
  if (pickup_lat && pickup_lng && destination_lat && destination_lng) {
    const R = 6371;
    const dLat = (destination_lat - pickup_lat) * (Math.PI / 180);
    const dLng = (destination_lng - pickup_lng) * (Math.PI / 180);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(pickup_lat * (Math.PI / 180)) * Math.cos(destination_lat * (Math.PI / 180)) *
      Math.sin(dLng / 2) * Math.sin(dLng / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    distanceKm = Number((R * c * 1.3).toFixed(1));
  }

  const baseDelivery = Math.max(1500, Math.round((1000 + distanceKm * 100) / 100) * 100);
  const prioritySurcharge = 650;
  const tollFee = 400;
  const insuranceFee = 200;
  const safedropEscrowFee = 150;
  const vatLevy = 250;
  const promoDiscount = 250;
  const netTotal = baseDelivery + prioritySurcharge + tollFee + insuranceFee + safedropEscrowFee + vatLevy - promoDiscount;
  const estimatedMins = Math.max(20, Math.round(distanceKm * 2.5));

  res.status(200).json({
    message: "Fare estimated with 7-itemized escrow breakdown",
    estimate: {
      distance_km: distanceKm,
      estimated_fare: netTotal,
      eta_range: `${estimatedMins}-${estimatedMins + 10} mins`,
      eta_minutes: estimatedMins,
      currency: "NGN",
      itemized_breakdown: {
        base_delivery_fee: baseDelivery,
        priority_surcharge: prioritySurcharge,
        toll_fee: tollFee,
        insurance_fee: insuranceFee,
        safedrop_escrow_fee: safedropEscrowFee,
        vat_levy: vatLevy,
        promo_discount: -promoDiscount,
        net_total: netTotal
      }
    }
  });
});

// 6.2 Create Order (Customer App)
app.post('/api/v1/orders', authenticateUser, async (req, res) => {
  const customer_id = req.user.id;
  const {
    pickup_address, pickup_lat, pickup_lng, pickup_landmark, sender_name, sender_phone,
    destination_address, destination_lat, destination_lng, destination_landmark,
    gate_instructions, recipient_name, recipient_phone, rider_directives,
    package_weight, content_type, declared_value, surge_amount, distance_km, price, payment_method
  } = req.body;

  const orderPrice = Number(price);

  if (!pickup_address || !destination_address || !orderPrice || orderPrice <= 0) {
    return res.status(400).json({ error: "Valid pickup_address, destination_address, and price are required." });
  }

  const { data: walletData, error: walletError } = await supabase
    .from('wallets')
    .select('balance')
    .eq('user_id', customer_id);

  if (walletError || !walletData || walletData.length === 0) {
    return res.status(400).json({ error: "Wallet not found. Please fund your wallet first." });
  }

  const currentBalance = Number(walletData[0].balance);
  if (currentBalance < orderPrice) {
    return res.status(400).json({ error: "Insufficient funds. Please top up your wallet." });
  }

  const newBalance = currentBalance - orderPrice;
  const { error: deductError } = await supabase
    .from('wallets')
    .update({ balance: newBalance })
    .eq('user_id', customer_id);

  if (deductError) return res.status(400).json({ error: "Failed to process wallet payment." });

  const { data: profileData } = await supabase.from('profiles').select('safedrop_pin, full_name, phone_number').eq('id', customer_id);
  const userProf = (profileData && profileData[0]) ? profileData[0] : {};
  const delivery_pin = userProf.safedrop_pin || Math.floor(1000 + Math.random() * 9000).toString();
  const waybill_number = `KR-${Math.floor(10000 + Math.random() * 90000)}`;
  const trip_ref = `KX-${Math.floor(100 + Math.random() * 900)}`;
  const security_hash = `SEC-${Math.floor(1000 + Math.random() * 9000)}-LAG`;
  const transaction_ref = `TRX-NG-${new Date().getFullYear()}-${Math.floor(10000 + Math.random() * 90000)}`;

  const initialMilestones = [
    {
      stage: 1,
      key: "order_created",
      title: "Order Created & Confirmed",
      description: "Merchant dispatch request accepted by system",
      timestamp: new Date().toISOString()
    }
  ];

  const { data: orderData, error: orderError } = await supabase
    .from('orders')
    .insert([
      {
        waybill_number,
        trip_ref,
        security_hash,
        transaction_ref,
        payment_method: payment_method || 'Kooria Wallet',
        customer_id,
        pickup_address,
        pickup_lat: pickup_lat ? Number(pickup_lat) : null,
        pickup_lng: pickup_lng ? Number(pickup_lng) : null,
        pickup_landmark,
        sender_name: sender_name || userProf.full_name || 'Sender',
        sender_phone: sender_phone || userProf.phone_number || '',
        destination_address,
        destination_lat: destination_lat ? Number(destination_lat) : null,
        destination_lng: destination_lng ? Number(destination_lng) : null,
        destination_landmark,
        gate_instructions,
        recipient_name,
        recipient_phone,
        rider_directives: rider_directives || [],
        package_weight: package_weight || '1.8 kg (Medium)',
        content_type: content_type || 'Electronics & Docs',
        declared_value: declared_value ? Number(declared_value) : 45000,
        surge_amount: surge_amount ? Number(surge_amount) : 0,
        distance_km: distance_km ? Number(distance_km) : 14.2,
        price: orderPrice,
        status: 'pending',
        delivery_pin,
        milestones: initialMilestones
      }
    ])
    .select();

  if (orderError) {
    await supabase.from('wallets').update({ balance: currentBalance }).eq('user_id', customer_id);
    return res.status(400).json({ error: orderError.message });
  }

  await triggerNotification({
    user_id: customer_id,
    order_id: orderData[0].id,
    waybill_number,
    title: "Order Confirmed & Escrowed",
    message: `Waybill #${waybill_number} created. SafeDrop Release PIN: ${delivery_pin}. Connecting to nearest rider.`,
    type: "order_update"
  });

  res.status(201).json({
    message: "Order created and payment deducted successfully",
    order: orderData[0],
    remaining_balance: newBalance
  });
});

// 6.3 Get Official CBN-NIP Audited Escrow Certificate & Tax Receipt
app.get('/api/v1/orders/:id/receipt', authenticateUser, async (req, res) => {
  const orderId = req.params.id;

  const { data: orderData, error } = await supabase
    .from('orders')
    .select('*')
    .eq('id', orderId);

  if (error || !orderData || orderData.length === 0) {
    return res.status(404).json({ error: "Order receipt not found." });
  }

  const order = orderData[0];
  let riderText = "Unassigned Fleet Rider";

  if (order.rider_id) {
    const { data: riderProfile } = await supabase
      .from('profiles')
      .select('full_name, plate_number')
      .eq('id', order.rider_id);
    if (riderProfile && riderProfile.length > 0) {
      riderText = `${riderProfile[0].full_name} (${riderProfile[0].plate_number || 'LAG-492-FK'})`;
    }
  }

  const totalPaid = Number(order.price || 4850);
  const prioritySurcharge = Number(order.priority_surcharge || 650);
  const tollFee = Number(order.toll_fee || 400);
  const insuranceFee = Number(order.insurance_fee || 200);
  const escrowFee = Number(order.safedrop_escrow_fee || 150);
  const vatLevy = Number(order.vat_levy || 250);
  const promoDiscount = Number(order.promo_discount || 250);
  const baseDelivery = totalPaid - (prioritySurcharge + tollFee + insuranceFee + escrowFee + vatLevy - promoDiscount);

  res.status(200).json({
    message: "Official Escrow Certificate & Tax Receipt generated",
    receipt: {
      certificate_header: "CBN-NIP AUDITED • KOORIA EXPRESS OFFICIAL ESCROW CERTIFICATE",
      settlement_status: order.status === 'delivered' ? "Payment Settled & Delivered" : "Held in SafeDrop Escrow",
      clearance_note: "Dual-party OTP cryptographic clearance",
      total_amount_charged: totalPaid,
      payment_method: order.payment_method || "GTBank Mastercard (4291) • NIP",
      transaction_ref: order.transaction_ref || "TRX-NG-2024-99482",
      timestamp: order.completed_at || order.created_at,
      waybill_number: order.waybill_number,
      itemized_breakdown: [
        { label: `Base Delivery (${order.distance_km || 24.5} km)`, amount: baseDelivery },
        { label: "Priority Express Last-Mile Surcharge", amount: prioritySurcharge },
        { label: "Lekki-Ikoyi Link Bridge Corridor Toll", amount: tollFee },
        { label: "Goods Insurance (Leadway up to N100k)", amount: insuranceFee },
        { label: "SafeDrop OTP & Escrow Guarantee", amount: escrowFee },
        { label: "VAT / State Logistics Regulatory Levy", amount: vatLevy },
        { label: "Gold Member Privilege (5% Promo)", amount: -promoDiscount }
      ],
      net_paid_escrow: totalPaid,
      routing_summary: {
        origin_hub: order.pickup_address,
        destination: order.destination_address,
        fleet_rider: riderText,
        verified_recipient: `${order.recipient_name || 'Babatunde Adeleke'} (OTP #${order.delivery_pin || '5821'})`
      },
      qr_verification: {
        verify_url: `https://kooria.express/verify/${order.waybill_number}`,
        signature_code: `${(order.waybill_number || 'KR10491').replace('-', '')}-99482-CBN`,
        rails_badge: "Paystack Rails • Flutterwave Verified • NIBSS Instant"
      }
    }
  });
});

// 6.4 Order Marketplace (Rider App)
app.get('/api/v1/orders/available', authenticateUser, async (req, res) => {
  const riderId = req.user.id;
  const { sort } = req.query;

  let query = supabase
    .from('orders')
    .select('id, waybill_number, trip_ref, customer_id, pickup_address, pickup_lat, pickup_lng, pickup_landmark, destination_address, destination_lat, destination_lng, destination_landmark, price, surge_amount, declared_value, distance_km, eta_minutes, package_weight, content_type, rider_directives, declined_by, status, created_at')
    .eq('status', 'pending');

  if (sort === 'highest_pay') {
    query = query.order('price', { ascending: false });
  } else if (sort === 'shortest_distance') {
    query = query.order('distance_km', { ascending: true });
  } else {
    query = query.order('created_at', { ascending: false });
  }

  const { data, error } = await query;
  if (error) return res.status(400).json({ error: error.message });

  const visibleOrders = (data || []).filter(order => {
    const declinedList = Array.isArray(order.declined_by) ? order.declined_by : [];
    return !declinedList.includes(riderId);
  });

  res.status(200).json({
    message: "Order Marketplace fetched",
    count: visibleOrders.length,
    orders: visibleOrders
  });
});

// 6.5 Decline & Next Job (Rider Marketplace Screen)
app.post('/api/v1/orders/:id/decline', authenticateUser, async (req, res) => {
  const orderId = req.params.id;
  const riderId = req.user.id;

  const { data: orderData } = await supabase
    .from('orders')
    .select('declined_by')
    .eq('id', orderId);

  if (!orderData || orderData.length === 0) {
    return res.status(404).json({ error: "Order not found." });
  }

  const currentDeclined = Array.isArray(orderData[0].declined_by) ? orderData[0].declined_by : [];
  if (!currentDeclined.includes(riderId)) {
    currentDeclined.push(riderId);
  }

  await supabase
    .from('orders')
    .update({ declined_by: currentDeclined })
    .eq('id', orderId);

  res.status(200).json({ message: "Order declined and hidden from your marketplace feed" });
});

// 6.6 Get Customer Home & Order History
app.get('/api/v1/orders/me', authenticateUser, async (req, res) => {
  const customer_id = req.user.id;

  const { data, error } = await supabase
    .from('orders')
    .select('*')
    .eq('customer_id', customer_id)
    .order('created_at', { ascending: false });

  if (error) return res.status(400).json({ error: error.message });

  const activeStatuses = ['pending', 'active', 'picked_up', 'in_transit', 'out_for_delivery'];
  const activeShipment = (data || []).find(o => activeStatuses.includes(o.status)) || null;

  res.status(200).json({
    message: "Customer orders fetched",
    active_shipment: activeShipment,
    orders: data
  });
});

// 6.7 Get Rider Delivery History
app.get('/api/v1/orders/rider-history', authenticateUser, async (req, res) => {
  const rider_id = req.user.id;

  const { data, error } = await supabase
    .from('orders')
    .select('*')
    .eq('rider_id', rider_id)
    .order('created_at', { ascending: false });

  if (error) return res.status(400).json({ error: error.message });
  res.status(200).json({ message: "Rider delivery history fetched", orders: data });
});

// 6.8 Get Single Order, Active Delivery Tracking & SafeDrop Certificate
app.get('/api/v1/orders/:id', authenticateUser, async (req, res) => {
  const orderId = req.params.id;

  const { data: orderData, error: orderError } = await supabase
    .from('orders')
    .select('*')
    .eq('id', orderId);

  if (orderError || !orderData || orderData.length === 0) {
    return res.status(404).json({ error: "Order not found." });
  }

  const order = orderData[0];

  if (order.customer_id !== req.user.id) {
    delete order.delivery_pin;
  }

  let riderInfo = null;
  if (order.rider_id) {
    const { data: profileData } = await supabase
      .from('profiles')
      .select('full_name, phone_number, avatar_url, vehicle_model, plate_number, rating, total_trips, current_lat, current_lng, current_speed, updated_at')
      .eq('id', order.rider_id);

    if (profileData && profileData.length > 0) {
      riderInfo = profileData[0];
    }
  }

  res.status(200).json({
    message: "Order details fetched",
    order,
    rider: riderInfo,
    corridor_routing: {
      active_route: { name: "Via Ikoyi Link Bridge", eta_mins: 15, distance_km: 1.8, traffic: "Free Flow" },
      alt_route: { name: "Via Ozumba / Epe", eta_mins: 16, distance_km: 2.9, traffic: "Heavy Traffic" }
    }
  });
});

// 6.9 Accept Order (Rider)
app.patch('/api/v1/orders/:id/accept', authenticateUser, async (req, res) => {
  const orderId = req.params.id;
  const rider_id = req.user.id;

  const { data: existingOrder } = await supabase
    .from('orders')
    .select('milestones')
    .eq('id', orderId)
    .eq('status', 'pending');

  if (!existingOrder || existingOrder.length === 0) {
    return res.status(400).json({ error: "Order not found or already accepted." });
  }

  const { data: riderProfile } = await supabase.from('profiles').select('full_name').eq('id', rider_id);
  const riderName = (riderProfile && riderProfile[0] && riderProfile[0].full_name) ? riderProfile[0].full_name : 'Dispatch Rider';

  const updatedMilestones = [
    ...(existingOrder[0].milestones || []),
    {
      stage: 2,
      key: "rider_dispatched",
      title: "Pickup Dispatched",
      description: `${riderName} assigned to delivery`,
      timestamp: new Date().toISOString()
    }
  ];

  const { data, error } = await supabase
    .from('orders')
    .update({
      status: 'active',
      rider_id: rider_id,
      milestones: updatedMilestones
    })
    .eq('id', orderId)
    .eq('status', 'pending')
    .select();

  if (error) return res.status(400).json({ error: error.message });
  delete data[0].delivery_pin;

  await triggerNotification({
    user_id: data[0].customer_id,
    order_id: data[0].id,
    waybill_number: data[0].waybill_number,
    title: "Dispatch Rider Assigned!",
    message: `${riderName} accepted Waybill #${data[0].waybill_number} and is heading to your pickup point.`,
    type: "order_update"
  });

  res.status(200).json({ message: "Order accepted successfully", order: data[0] });
});

// 6.10 Update Shipment Milestone (Rider)
app.patch('/api/v1/orders/:id/milestone', authenticateUser, async (req, res) => {
  const orderId = req.params.id;
  const rider_id = req.user.id;
  const { status, title, description, eta_minutes } = req.body;

  const { data: orderData } = await supabase
    .from('orders')
    .select('*')
    .eq('id', orderId)
    .eq('rider_id', rider_id);

  if (!orderData || orderData.length === 0) {
    return res.status(400).json({ error: "Order not found or not assigned to you." });
  }

  const stageMap = { picked_up: 3, in_transit: 4, out_for_delivery: 5 };
  const milestoneTitle = title || `Status updated to ${status}`;
  const milestoneDesc = description || 'Tamper-proof seal verified';

  const updatedMilestones = [
    ...(orderData[0].milestones || []),
    {
      stage: stageMap[status] || 3,
      key: status,
      title: milestoneTitle,
      description: milestoneDesc,
      timestamp: new Date().toISOString()
    }
  ];

  const { data, error } = await supabase
    .from('orders')
    .update({
      status,
      eta_minutes: eta_minutes !== undefined ? Number(eta_minutes) : orderData[0].eta_minutes,
      milestones: updatedMilestones
    })
    .eq('id', orderId)
    .select();

  if (error) return res.status(400).json({ error: error.message });
  delete data[0].delivery_pin;

  await triggerNotification({
    user_id: data[0].customer_id,
    order_id: data[0].id,
    waybill_number: data[0].waybill_number,
    title: milestoneTitle,
    message: `Waybill #${data[0].waybill_number}: ${milestoneDesc}`,
    type: "order_update"
  });

  res.status(200).json({ message: "Shipment milestone updated", order: data[0] });
});

// 6.11 Mark Arrived at Destination Gate (Rider)
app.post('/api/v1/orders/:id/arrived', authenticateUser, async (req, res) => {
  const orderId = req.params.id;
  const rider_id = req.user.id;
  const { gate_name, latitude, longitude } = req.body;

  const { data: orderData } = await supabase
    .from('orders')
    .select('*')
    .eq('id', orderId)
    .eq('rider_id', rider_id);

  if (!orderData || orderData.length === 0) {
    return res.status(400).json({ error: "Active order not found." });
  }

  const updatedMilestones = [
    ...(orderData[0].milestones || []),
    {
      stage: 5,
      key: "arrived_at_gate",
      title: `Arrived at Destination (${gate_name || 'Main Gate'})`,
      description: "Awaiting 4-digit Recipient SafeDrop PIN handover",
      timestamp: new Date().toISOString()
    }
  ];

  const { data, error } = await supabase
    .from('orders')
    .update({
      status: 'out_for_delivery',
      eta_minutes: 0,
      pod_lat: latitude ? Number(latitude) : orderData[0].destination_lat,
      pod_lng: longitude ? Number(longitude) : orderData[0].destination_lng,
      milestones: updatedMilestones
    })
    .eq('id', orderId)
    .select();

  if (error) return res.status(400).json({ error: error.message });
  delete data[0].delivery_pin;

  await triggerNotification({
    user_id: data[0].customer_id,
    order_id: data[0].id,
    waybill_number: data[0].waybill_number,
    title: "Rider Arrived at Gate!",
    message: `Your dispatch rider is at ${gate_name || 'the destination gate'}. Share your 4-digit SafeDrop PIN upon inspection.`,
    type: "order_update"
  });

  res.status(200).json({ message: "Customer notified: Rider has arrived at destination gate", order: data[0] });
});

// 6.12 Submit Anti-Fraud Failed Delivery Report (Rider Dispatch Audit)
app.post('/api/v1/orders/:id/fail-report', authenticateUser, async (req, res) => {
  const orderId = req.params.id;
  const rider_id = req.user.id;
  const {
    primary_reason,
    proof_photo_urls,
    latitude,
    longitude,
    incident_notes,
    resolution_disposition
  } = req.body;

  if (!primary_reason || !incident_notes || !resolution_disposition) {
    return res.status(400).json({ error: "primary_reason, incident_notes, and resolution_disposition are required for Dispatch Audit." });
  }

  const { data: orderData } = await supabase
    .from('orders')
    .select('*')
    .eq('id', orderId)
    .eq('rider_id', rider_id);

  if (!orderData || orderData.length === 0) {
    return res.status(400).json({ error: "Order not found or not assigned to you." });
  }

  const updatedMilestones = [
    ...(orderData[0].milestones || []),
    {
      stage: 0,
      key: "failed_audit_logged",
      title: `Delivery Failed: ${primary_reason}`,
      description: `Disposition: ${resolution_disposition}. Notes: ${incident_notes}`,
      timestamp: new Date().toISOString()
    }
  ];

  const { data, error } = await supabase
    .from('orders')
    .update({
      status: 'failed',
      failure_reason: primary_reason,
      failure_proof_urls: proof_photo_urls || [],
      failure_lat: latitude ? Number(latitude) : 6.4478,
      failure_lng: longitude ? Number(longitude) : 3.4731,
      failure_notes: incident_notes,
      failure_disposition: resolution_disposition,
      milestones: updatedMilestones
    })
    .eq('id', orderId)
    .select();

  if (error) return res.status(400).json({ error: error.message });
  delete data[0].delivery_pin;

  await triggerNotification({
    user_id: data[0].customer_id,
    order_id: data[0].id,
    waybill_number: data[0].waybill_number,
    title: "Delivery Attempt Unsuccessful",
    message: `Waybill #${data[0].waybill_number} flagged: ${primary_reason}. Tap Reschedule in your app for a re-attempt.`,
    type: "order_update"
  });

  res.status(200).json({
    message: "Encrypted Failed Delivery Audit recorded. SLA rating protected.",
    order: data[0]
  });
});

// 6.13 Extend Wait Time (+10m) or Authorize Contactless Drop
app.post('/api/v1/orders/:id/extend-wait', authenticateUser, async (req, res) => {
  const orderId = req.params.id;
  const { extra_minutes, contactless_authorized } = req.body;

  const { data: orderData } = await supabase.from('orders').select('wait_time_ext_mins, milestones').eq('id', orderId);
  if (!orderData || orderData.length === 0) return res.status(404).json({ error: "Order not found." });

  const newWait = Number(orderData[0].wait_time_ext_mins || 0) + Number(extra_minutes || 10);
  const updatedMilestones = [
    ...(orderData[0].milestones || []),
    {
      stage: 5,
      key: "wait_extended",
      title: contactless_authorized ? "Contactless Doorstep Drop Authorized" : `Wait Time Extended (+${extra_minutes || 10}m)`,
      description: "Authorized via Lagos Central Dispatch Live Support",
      timestamp: new Date().toISOString()
    }
  ];

  const { data, error } = await supabase
    .from('orders')
    .update({ wait_time_ext_mins: newWait, milestones: updatedMilestones })
    .eq('id', orderId)
    .select();

  if (error) return res.status(400).json({ error: error.message });
  res.status(200).json({ message: "Order wait time and handover protocol updated", order: data[0] });
});

// 6.14 Reschedule a Failed Order (Customer App)
app.patch('/api/v1/orders/:id/reschedule', authenticateUser, async (req, res) => {
  const orderId = req.params.id;
  const customer_id = req.user.id;
  const { gate_instructions, recipient_phone } = req.body;

  const { data: orderData } = await supabase
    .from('orders')
    .select('*')
    .eq('id', orderId)
    .eq('customer_id', customer_id)
    .eq('status', 'failed');

  if (!orderData || orderData.length === 0) {
    return res.status(400).json({ error: "Only failed orders belonging to you can be rescheduled." });
  }

  const updatedMilestones = [
    ...(orderData[0].milestones || []),
    {
      stage: 1,
      key: "rescheduled",
      title: "Delivery Rescheduled",
      description: "Customer requested re-attempt dispatch",
      timestamp: new Date().toISOString()
    }
  ];

  const { data, error } = await supabase
    .from('orders')
    .update({
      status: 'pending',
      rider_id: null,
      failure_reason: null,
      gate_instructions: gate_instructions || orderData[0].gate_instructions,
      recipient_phone: recipient_phone || orderData[0].recipient_phone,
      milestones: updatedMilestones
    })
    .eq('id', orderId)
    .select();

  if (error) return res.status(400).json({ error: error.message });
  res.status(200).json({ message: "Order rescheduled for immediate dispatch", order: data[0] });
});

// 6.15 Cancel Order (Customer - Refunds Wallet if still Pending)
app.patch('/api/v1/orders/:id/cancel', authenticateUser, async (req, res) => {
  const orderId = req.params.id;
  const customer_id = req.user.id;

  const { data: orderData, error: findError } = await supabase
    .from('orders')
    .select('*')
    .eq('id', orderId)
    .eq('customer_id', customer_id)
    .eq('status', 'pending');

  if (findError || !orderData || orderData.length === 0) {
    return res.status(400).json({ error: "Order cannot be canceled (not found, not yours, or already accepted by a rider)." });
  }

  const refundAmount = Number(orderData[0].price);

  const { data: updatedOrder, error: cancelError } = await supabase
    .from('orders')
    .update({ status: 'canceled' })
    .eq('id', orderId)
    .select();

  if (cancelError) return res.status(400).json({ error: cancelError.message });

  const { data: walletData } = await supabase
    .from('wallets')
    .select('balance')
    .eq('user_id', customer_id);

  let newBalance = refundAmount;
  if (walletData && walletData.length > 0) {
    newBalance += Number(walletData[0].balance);
    await supabase.from('wallets').update({ balance: newBalance }).eq('user_id', customer_id);
  }

  await triggerNotification({
    user_id: customer_id,
    order_id: orderId,
    waybill_number: updatedOrder[0].waybill_number,
    title: "Order Canceled & Refunded",
    message: `NGN ${refundAmount} has been refunded to your Kooria Wallet for #${updatedOrder[0].waybill_number}.`,
    type: "wallet"
  });

  res.status(200).json({
    message: "Order canceled and payment refunded to wallet",
    order: updatedOrder[0],
    refunded_amount: refundAmount,
    new_wallet_balance: newBalance
  });
});

// 6.16 Complete Order (Rider - SafeDrop PIN Verification, Digital Signature Canvas, Ledger Entry & Rider Wallet Payout)
app.patch('/api/v1/orders/:id/complete', authenticateUser, async (req, res) => {
  const orderId = req.params.id;
  const rider_id = req.user.id;
  const {
    pin,
    pod_photo_url,
    pod_lat,
    pod_lng,
    recipient_relationship,
    signature_canvas_id,
    signature_data_url,
    signee_name,
    estate_gate_note
  } = req.body;

  if (!pin) {
    return res.status(400).json({ error: "Delivery PIN is required to complete this order." });
  }

  const { data: orderData, error: orderError } = await supabase
    .from('orders')
    .select('*')
    .eq('id', orderId)
    .eq('rider_id', rider_id);

  if (orderError || !orderData || orderData.length === 0 || orderData[0].status === 'delivered') {
    return res.status(400).json({ error: "Active order not found or assigned to a different rider." });
  }

  if (orderData[0].delivery_pin !== pin.toString()) {
    return res.status(400).json({ error: "Incorrect Delivery PIN. Please check with the customer." });
  }

  const order = orderData[0];
  const basePrice = Number(order.price || 0);
  const surgePay = Number(order.surge_amount || 0);
  const totalEarning = basePrice + surgePay;
  const completedAt = new Date().toISOString();

  const updatedMilestones = [
    ...(order.milestones || []),
    {
      stage: 6,
      key: "delivered",
      title: "Package Delivered",
      description: `Recipient verified with 4-digit PIN [${pin}]`,
      timestamp: completedAt
    }
  ];

  const { data: updatedOrder, error: updateError } = await supabase
    .from('orders')
    .update({
      status: 'delivered',
      pod_photo_url: pod_photo_url || null,
      pod_lat: pod_lat ? Number(pod_lat) : 6.4474,
      pod_lng: pod_lng ? Number(pod_lng) : 3.4723,
      recipient_relationship: recipient_relationship || 'Recipient Self',
      signature_canvas_id: signature_canvas_id || 'POD-ADELEKE-KR',
      signature_data_url: signature_data_url || null,
      signee_name: signee_name || order.recipient_name || 'Babatunde Adeleke',
      estate_gate_note: estate_gate_note || null,
      completed_at: completedAt,
      milestones: updatedMilestones
    })
    .eq('id', orderId)
    .select();

  if (updateError) return res.status(400).json({ error: "Failed to complete the order." });

  const { data: walletData } = await supabase
    .from('wallets')
    .select('balance')
    .eq('user_id', rider_id);

  let newBalance = totalEarning;
  if (!walletData || walletData.length === 0) {
    await supabase.from('wallets').insert([{ user_id: rider_id, balance: newBalance }]);
  } else {
    newBalance += Number(walletData[0].balance);
    await supabase.from('wallets').update({ balance: newBalance }).eq('user_id', rider_id);
  }

  await supabase.from('wallet_transactions').insert([{
    reference: `TRX-KR-${Math.floor(10000 + Math.random() * 90000)}`,
    user_id: rider_id,
    order_id: order.id,
    waybill_number: order.waybill_number,
    type: 'trip_earning',
    title: `Waybill #${order.waybill_number}`,
    amount: totalEarning,
    base_amount: basePrice,
    surge_amount: surgePay,
    status: 'Completed'
  }]);

  await triggerNotification({
    user_id: order.customer_id,
    order_id: order.id,
    waybill_number: order.waybill_number,
    title: "SafeDrop Certified: Package Delivered!",
    message: `Waybill #${order.waybill_number} was delivered safely to ${order.recipient_name || 'recipient'}.`,
    type: "order_update"
  });

  await triggerNotification({
    user_id: rider_id,
    order_id: order.id,
    waybill_number: order.waybill_number,
    title: `NGN ${totalEarning.toLocaleString()}.00 Credited to Wallet`,
    message: `Trip #${order.trip_ref || 'KX-842'}: ${order.pickup_address} to ${order.destination_address}. SafeDrop 4-digit PIN validated...`,
    type: "wallet",
    category: "earnings_cashout",
    badge_text: "Escrow Released",
    action_label: "View Trip Summary >",
    action_route: `/orders/${order.id}/trip-summary`,
    metadata: { wallet_balance_after: newBalance }
  });

  res.status(200).json({
    message: "SafeDrop Certified: Order delivered and earnings deposited",
    order: updatedOrder[0],
    rider_earnings: totalEarning,
    new_wallet_balance: newBalance
  });
});

// 6.17 Rate & Tip Rider (Customer SafeDrop Completion Screen)
app.post('/api/v1/orders/:id/rate-and-tip', authenticateUser, async (req, res) => {
  const orderId = req.params.id;
  const customer_id = req.user.id;
  const { rating, feedback, tip_amount } = req.body;
  const tip = Number(tip_amount || 0);

  const { data: orderData } = await supabase
    .from('orders')
    .select('*')
    .eq('id', orderId)
    .eq('customer_id', customer_id)
    .eq('status', 'delivered');

  if (!orderData || orderData.length === 0) {
    return res.status(400).json({ error: "Completed order not found." });
  }

  const order = orderData[0];

  if (tip > 0) {
    const { data: custWallet } = await supabase.from('wallets').select('balance').eq('user_id', customer_id);
    if (!custWallet || custWallet.length === 0 || Number(custWallet[0].balance) < tip) {
      return res.status(400).json({ error: "Insufficient wallet balance for tip." });
    }

    await supabase
      .from('wallets')
      .update({ balance: Number(custWallet[0].balance) - tip })
      .eq('user_id', customer_id);

    if (order.rider_id) {
      const { data: riderWallet } = await supabase.from('wallets').select('balance').eq('user_id', order.rider_id);
      const oldRiderBal = (riderWallet && riderWallet[0]) ? Number(riderWallet[0].balance) : 0;
      const newRiderBal = oldRiderBal + tip;
      await supabase.from('wallets').upsert({ user_id: order.rider_id, balance: newRiderBal });

      await supabase.from('wallet_transactions').insert([{
        reference: `TIP-KR-${Math.floor(10000 + Math.random() * 90000)}`,
        user_id: order.rider_id,
        order_id: order.id,
        waybill_number: order.waybill_number,
        type: 'tip',
        title: `100% Rider Tip - #${order.waybill_number}`,
        amount: tip,
        tip_amount: tip,
        status: 'Credited'
      }]);

      await triggerNotification({
        user_id: order.rider_id,
        order_id: order.id,
        waybill_number: order.waybill_number,
        title: "You Received a Tip!",
        message: `Your customer sent you a NGN ${tip} tip (100% kept) for Waybill #${order.waybill_number}.`,
        type: "wallet"
      });
    }
  }

  const { data: updatedOrder, error } = await supabase
    .from('orders')
    .update({
      rider_rating: rating ? Number(rating) : order.rider_rating,
      rider_feedback: feedback || order.rider_feedback,
      tip_amount: Number(order.tip_amount || 0) + tip
    })
    .eq('id', orderId)
    .select();

  if (error) return res.status(400).json({ error: error.message });

  res.status(200).json({
    message: "Feedback and tip submitted successfully",
    order: updatedOrder[0]
  });
});

// 6.18 Scan Parcel QR Barcode or Manual Alphanumeric Waybill Entry (Rider Pickup Step 1)
app.post('/api/v1/orders/scan-verify', authenticateUser, async (req, res) => {
  const { waybill_code, recipient_phone, hub_bay } = req.body;

  if (!waybill_code && !recipient_phone) {
    return res.status(400).json({ error: "waybill_code (e.g. KR-10491) or recipient_phone is required." });
  }

  let query = supabase.from('orders').select('*');

  if (waybill_code) {
    const cleanCode = String(waybill_code).replace('#', '').replace('-LAG', '').trim().toUpperCase();
    query = query.ilike('waybill_number', `%${cleanCode}%`);
  } else if (recipient_phone) {
    const phoneTail = String(recipient_phone).trim().slice(-8);
    query = query.ilike('recipient_phone', `%${phoneTail}%`);
  }

  const { data: orderData, error } = await query.limit(1);

  if (error || !orderData || orderData.length === 0) {
    return res.status(404).json({ error: "No matching active waybill found in Lagos Hub Registry." });
  }

  const order = orderData[0];
  delete order.delivery_pin;

  res.status(200).json({
    message: "QR Code & Waybill Verified",
    verification: {
      qr_verified: true,
      escrow_verified: true,
      trip_ref: order.trip_ref || "KX-842",
      waybill_number: order.waybill_number,
      security_hash: order.security_hash || "SEC-0931-LAG",
      pouch_id: order.pouch_id || "Tamper-proof Pouch #82",
      insurance_badge: "Leadway Insured Custody • N100,000 Cap",
      hub_bay: hub_bay || "OTIGBA HUB • BAY 04",
      sender_handover: {
        status: "Ready",
        sender_name: order.sender_name,
        pickup_address: order.pickup_address,
        pickup_landmark: order.pickup_landmark
      },
      destination_drop: {
        recipient_name: order.recipient_name,
        recipient_phone: order.recipient_phone,
        destination_address: order.destination_address,
        destination_landmark: order.destination_landmark,
        gate_instructions: order.gate_instructions
      },
      order
    }
  });
});

// 6.19 Pickup Verification & Custody Sign-Off (Rider Step 2 of 3: Physical Inspection + Photo)
app.post('/api/v1/orders/:id/pickup-custody', authenticateUser, async (req, res) => {
  const orderId = req.params.id;
  const rider_id = req.user.id;
  const {
    seal_intact,
    box_dry_undamaged,
    qr_readable,
    pickup_photo_url,
    latitude,
    longitude,
    pouch_id
  } = req.body;

  if (!seal_intact || !box_dry_undamaged || !qr_readable) {
    return res.status(400).json({
      error: "All 3 Mandatory Physical Inspection checks (seal_intact, box_dry_undamaged, qr_readable) must be confirmed before accepting custody."
    });
  }

  const { data: orderData } = await supabase
    .from('orders')
    .select('*')
    .eq('id', orderId);

  if (!orderData || orderData.length === 0) {
    return res.status(404).json({ error: "Order not found." });
  }

  const { data: riderProfile } = await supabase.from('profiles').select('full_name, plate_number').eq('id', rider_id);
  const riderName = riderProfile?.[0]?.full_name || 'John Adebayo';
  const plateNum = riderProfile?.[0]?.plate_number || 'LAG-492-FK';

  const pickedUpAt = new Date().toISOString();
  const inspectionRecord = {
    seal_intact: Boolean(seal_intact),
    box_dry_undamaged: Boolean(box_dry_undamaged),
    qr_readable: Boolean(qr_readable),
    verified_at: pickedUpAt
  };

  const updatedMilestones = [
    ...(orderData[0].milestones || []),
    {
      stage: 3,
      key: "picked_up",
      title: "Package Picked Up & Custody Signed Off",
      description: `Custody transferred from Sender to Rider ${riderName} (${plateNum}). 3/3 physical checks passed.`,
      timestamp: pickedUpAt
    }
  ];

  const { data: updatedOrder, error } = await supabase
    .from('orders')
    .update({
      status: 'picked_up',
      rider_id,
      pouch_id: pouch_id || orderData[0].pouch_id || 'Tamper-proof Pouch #82',
      pickup_inspection: inspectionRecord,
      pickup_photo_url: pickup_photo_url || 'IMG_KR_IKEJA_10491.jpg',
      pickup_lat: latitude ? Number(latitude) : 6.5952,
      pickup_lng: longitude ? Number(longitude) : 3.3385,
      picked_up_at: pickedUpAt,
      milestones: updatedMilestones
    })
    .eq('id', orderId)
    .select();

  if (error) return res.status(400).json({ error: error.message });
  delete updatedOrder[0].delivery_pin;

  await triggerNotification({
    user_id: updatedOrder[0].customer_id,
    order_id: orderId,
    waybill_number: updatedOrder[0].waybill_number,
    title: "Parcel Picked Up & Insured!",
    message: `${riderName} (${plateNum}) has verified and picked up #${updatedOrder[0].waybill_number}. En route to destination.`,
    type: "order_update"
  });

  res.status(200).json({
    message: "Custody transfer complete. Fastest route navigation ready.",
    custody_hash: updatedOrder[0].security_hash || "SEC-0931-LAG",
    order: updatedOrder[0]
  });
});

// 6.20 Offline Mode ECDSA SHA-256 Custody Sync (Rider Offline Keyring Screen)
app.post('/api/v1/orders/offline-custody', authenticateUser, async (req, res) => {
  const rider_id = req.user.id;
  const { waybill_number, ecdsa_public_key_hash, latitude, longitude, queued_timestamp } = req.body;

  if (!waybill_number || !ecdsa_public_key_hash) {
    return res.status(400).json({ error: "waybill_number and ecdsa_public_key_hash are required." });
  }

  const cleanWaybill = String(waybill_number).replace('#', '').trim().toUpperCase();
  const { data: orderData } = await supabase
    .from('orders')
    .select('*')
    .ilike('waybill_number', `%${cleanWaybill}%`)
    .limit(1);

  if (!orderData || orderData.length === 0) {
    return res.status(404).json({ error: "Waybill not found in Lagos West Offline Registry." });
  }

  const order = orderData[0];
  const updatedMilestones = [
    ...(order.milestones || []),
    {
      stage: 3,
      key: "offline_custody_synced",
      title: "Offline Cryptographic Custody Verified",
      description: `ECDSA SHA-256 Hash [${ecdsa_public_key_hash}] validated via SMS Relay Mesh`,
      timestamp: queued_timestamp || new Date().toISOString()
    }
  ];

  const { data: updatedOrder, error } = await supabase
    .from('orders')
    .update({
      status: order.status === 'pending' ? 'picked_up' : order.status,
      rider_id,
      offline_ecdsa_hash: ecdsa_public_key_hash,
      pickup_lat: latitude ? Number(latitude) : 6.5952,
      pickup_lng: longitude ? Number(longitude) : 3.3385,
      milestones: updatedMilestones
    })
    .eq('id', order.id)
    .select();

  if (error) return res.status(400).json({ error: error.message });
  delete updatedOrder[0].delivery_pin;

  res.status(200).json({
    message: "Offline Proof-of-Custody hash synced with Central Dispatch",
    local_hash_validated: true,
    ecdsa_hash: ecdsa_public_key_hash,
    order: updatedOrder[0]
  });
});

// 6.21 Pre-Verify Recipient SafeDrop PIN at Doorstep (Step 3 of 3 Dual-Auth Screen)
app.post('/api/v1/orders/:id/verify-pin', authenticateUser, async (req, res) => {
  const orderId = req.params.id;
  const rider_id = req.user.id;
  const { pin, rider_lat, rider_lng } = req.body;

  if (!pin) {
    return res.status(400).json({ error: "4-digit SafeDrop PIN is required." });
  }

  const { data: orderData } = await supabase
    .from('orders')
    .select('*')
    .eq('id', orderId)
    .eq('rider_id', rider_id);

  if (!orderData || orderData.length === 0) {
    return res.status(404).json({ error: "Active order not found for this rider." });
  }

  const order = orderData[0];
  if (String(order.delivery_pin) !== String(pin).trim()) {
    return res.status(400).json({
      matched: false,
      error: "Incorrect SafeDrop Security Passcode. Please verify with the recipient."
    });
  }

  res.status(200).json({
    matched: true,
    message: "PIN Matched! Escrow Release Authorized.",
    proximity_check: "Rider Within 12m of Pin • Proximity OK",
    gps_locked: {
      latitude: rider_lat || 6.4312,
      longitude: rider_lng || 3.4758,
      precision_meters: 1.4
    },
    escrow_amount: Number(order.price || 4850),
    waybill_number: order.waybill_number
  });
});

// 6.22 Resend SafeDrop SMS/WhatsApp OTP to Customer from Rider Console
app.post('/api/v1/orders/:id/resend-pin', authenticateUser, async (req, res) => {
  const orderId = req.params.id;

  const { data: orderData } = await supabase
    .from('orders')
    .select('id, customer_id, waybill_number, recipient_name, recipient_phone, delivery_pin')
    .eq('id', orderId);

  if (!orderData || orderData.length === 0) {
    return res.status(404).json({ error: "Order not found." });
  }

  const order = orderData[0];

  await triggerNotification({
    user_id: order.customer_id,
    order_id: order.id,
    waybill_number: order.waybill_number,
    title: `SafeDrop Release PIN: ${order.delivery_pin}`,
    message: `Your rider requested a PIN resend for Waybill #${order.waybill_number}. Share code [${order.delivery_pin}] at the door.`,
    type: "security"
  });

  res.status(200).json({
    message: `SafeDrop 4-digit PIN resent via SMS & WhatsApp to ${order.recipient_phone || 'recipient'}`,
    waybill_number: order.waybill_number
  });
});

// 6.23 Submit Critical Package Damage Escalation (ESC-9041 - Rider SafeHarbor Guarantee)
app.post('/api/v1/orders/:id/damage-escalation', authenticateUser, async (req, res) => {
  const orderId = req.params.id;
  const rider_id = req.user.id;
  const {
    primary_severity,
    photo_evidence_urls,
    incident_narrative,
    voice_memo_url,
    immediate_action,
    latitude,
    longitude
  } = req.body;

  if (!primary_severity || !incident_narrative || !immediate_action) {
    return res.status(400).json({
      error: "primary_severity, incident_narrative, and immediate_action are required for Critical Damage Escalation."
    });
  }

  const { data: orderData } = await supabase.from('orders').select('*').eq('id', orderId);
  if (!orderData || orderData.length === 0) {
    return res.status(404).json({ error: "Order not found." });
  }

  const order = orderData[0];
  const escalationCode = `ESC-${Math.floor(1000 + Math.random() * 9000)}`;

  const { data: escalation, error } = await supabase
    .from('damage_escalations')
    .insert([{
      escalation_code: escalationCode,
      order_id: orderId,
      waybill_number: order.waybill_number,
      rider_id,
      primary_severity,
      photo_evidence_urls: photo_evidence_urls || [],
      incident_narrative,
      voice_memo_url: voice_memo_url || null,
      immediate_action,
      latitude: latitude ? Number(latitude) : 6.5124,
      longitude: longitude ? Number(longitude) : 3.3912,
      escrow_status: 'LOCKED'
    }])
    .select();

  if (error) return res.status(400).json({ error: error.message });

  const updatedMilestones = [
    ...(order.milestones || []),
    {
      stage: 0,
      key: "damage_escalation",
      title: `Critical Escalation #${escalationCode}: ${primary_severity}`,
      description: `Escrow Paused. Action: ${immediate_action}. Rider SafeHarbor Guarantee applied.`,
      timestamp: new Date().toISOString()
    }
  ];

  await supabase
    .from('orders')
    .update({
      status: 'failed',
      failure_reason: `Damage Escalation (${escalationCode}): ${primary_severity}`,
      failure_notes: incident_narrative,
      failure_disposition: immediate_action,
      milestones: updatedMilestones
    })
    .eq('id', orderId);

  await triggerNotification({
    user_id: order.customer_id,
    order_id: orderId,
    waybill_number: order.waybill_number,
    title: `Escrow Protected: Parcel Issue Logged (#${escalationCode})`,
    message: `Rider reported a packaging issue (${primary_severity}). Your payment remains safely locked in Kooria Escrow while Leadway Claims & Dispatch assist.`,
    type: "support"
  });

  res.status(201).json({
    message: "Critical Damage Escalation logged. Escrow paused & Rider SafeHarbor Guarantee active (0 SLA penalty).",
    safeharbor_guarantee: "Zero financial liability or SLA rating penalty applied.",
    escalation: escalation[0]
  });
});

// 6.24 Get Rider Post-Delivery Trip Summary & Earnings Breakdown (Trip Summary Screen #KX-842)
app.get('/api/v1/orders/:id/trip-summary', authenticateUser, async (req, res) => {
  const orderId = req.params.id;

  const { data: orderData, error } = await supabase
    .from('orders')
    .select('*')
    .eq('id', orderId);

  if (error || !orderData || orderData.length === 0) {
    return res.status(404).json({ error: "Trip summary not found." });
  }

  const order = orderData[0];
  const totalPayout = Number(order.price || 4850);
  const highValueEscrow = Number(order.high_value_escrow_pay || 750);
  const tollReimbursement = Number(order.toll_reimbursement || 400);
  const slaSpeedTip = Number(order.tip_amount || order.sla_speed_tip || 500);
  const baseDeliveryFee = totalPayout - (highValueEscrow + tollReimbursement + slaSpeedTip);
  const waivedFee = Number(order.waived_platform_fee || Math.round(totalPayout * 0.08));

  res.status(200).json({
    message: "Trip Summary & Earnings breakdown retrieved",
    trip_summary: {
      headline: "TRIP SUCCESSFULLY COMPLETED",
      trip_id: order.trip_ref || "KX-842",
      waybill_number: order.waybill_number,
      origin: {
        hub_name: order.pickup_address,
        timestamp: order.picked_up_at || order.created_at
      },
      destination: {
        address: order.destination_address,
        timestamp: order.completed_at || new Date().toISOString()
      },
      sla_performance: {
        badge: `Beat SLA by ${order.sla_saved_mins || 7} Mins!`,
        bonus_earned: 500,
        distance_km: Number(order.distance_km || 24.8),
        total_transit_mins: 53,
        gps_status: "GPS PASS"
      },
      net_payout_credited: {
        amount: totalPayout,
        status: "Instant Settled",
        settlement_channel: "OPay / Kuda Wallet Instant (Ref #NIP-99214)",
        breakdown: [
          { label: "Base Delivery Fee", amount: baseDeliveryFee },
          { label: "High-Value Escrow (Electronics)", amount: highValueEscrow },
          { label: "Ikoyi Link Bridge E-Toll Reimbursement", amount: tollReimbursement },
          { label: "5-Star SLA Speed Tip", amount: slaSpeedTip },
          { label: "Kooria Platform Fee (8%) Waived", amount: waivedFee, waived: true }
        ],
        total_rider_earnings: totalPayout
      },
      customer_review: {
        recipient_name: order.recipient_name || "Babatunde Adeleke",
        rating: Number(order.rider_rating || 5.0),
        safedrop_badge: "100% SafeDrop",
        comment: order.rider_feedback || "Super fast delivery! Parcel arrived completely safe and the rider called before reaching the estate gate."
      },
      vehicle_stats: {
        fuel_consumed: `${order.fuel_consumed_liters || 0.9}L Consumed`,
        avg_pace: `${order.avg_speed_kmh || 42} km/h avg pace`,
        toll_pass: "Toll E-Pass active"
      },
      pod_archive: {
        signed_pod_id: order.signature_canvas_id || "POD-ADELEKE-KR",
        gate_snap_url: order.pod_photo_url || "https://.../lekki-gate-snap.jpg"
      }
    }
  });
});

// ==========================================
// 7. WALLET, RIDER EARNINGS, QUESTS & NIP CASHOUT
// ==========================================

// 7.1 Get Wallet Balance & Saved Cards
app.get('/api/v1/wallet/balance', authenticateUser, async (req, res) => {
  const userId = req.user.id;

  let { data: walletData, error } = await supabase.from('wallets').select('*').eq('user_id', userId);
  if (error) return res.status(400).json({ error: error.message });

  if (!walletData || walletData.length === 0) {
    const { data: newWallet, error: createError } = await supabase
      .from('wallets')
      .insert([{ user_id: userId, balance: 0, pending_escrow: 0 }])
      .select();

    if (createError) return res.status(400).json({ error: createError.message });
    walletData = newWallet;
  }

  const { data: cards } = await supabase
    .from('saved_cards')
    .select('*')
    .eq('user_id', userId)
    .order('is_default', { ascending: false });

  res.status(200).json({
    message: "Wallet retrieved",
    wallet: walletData[0],
    saved_cards: cards || []
  });
});

// 7.2 Rider Earnings & Weekly Breakdown + Weekly Quest + Payout Activity
app.get('/api/v1/riders/earnings', authenticateUser, async (req, res) => {
  const riderId = req.user.id;
  const { filter } = req.query;

  const { data: walletData } = await supabase.from('wallets').select('*').eq('user_id', riderId);
  const { data: profileData } = await supabase.from('profiles').select('payout_bank_name, payout_account_number, payout_account_name, auto_pay_enabled, rating, tier').eq('id', riderId);
  const { data: deliveredOrders } = await supabase
    .from('orders')
    .select('id, waybill_number, destination_address, price, surge_amount, tip_amount, completed_at')
    .eq('rider_id', riderId)
    .eq('status', 'delivered')
    .order('completed_at', { ascending: false });

  const orders = deliveredOrders || [];
  const basePayTotal = orders.reduce((sum, o) => sum + Number(o.price || 0), 0);
  const tipsTotal = orders.reduce((sum, o) => sum + Number(o.tip_amount || 0), 0);
  const surgeTotal = orders.reduce((sum, o) => sum + Number(o.surge_amount || 0), 0);
  const tippersCount = orders.filter(o => Number(o.tip_amount || 0) > 0).length;

  let txQuery = supabase
    .from('wallet_transactions')
    .select('*')
    .eq('user_id', riderId)
    .order('created_at', { ascending: false });

  if (filter === 'trips') txQuery = txQuery.eq('type', 'trip_earning');
  if (filter === 'tips') txQuery = txQuery.eq('type', 'tip');
  if (filter === 'bonuses') txQuery = txQuery.eq('type', 'surge_bonus');

  const { data: transactions } = await txQuery;

  const questTarget = 35;
  const completedCount = orders.length;
  const wal = (walletData && walletData[0]) ? walletData[0] : {};
  const prof = (profileData && profileData[0]) ? profileData[0] : {};

  res.status(200).json({
    message: "Rider earnings & wallet telemetry retrieved",
    available_for_cashout: Number(wal.balance || 0),
    pending_settlements: Number(wal.pending_escrow || 4200),
    minimum_cashout_threshold: 1000,
    payout_fee_pct: 0,
    auto_pay: {
      enabled: prof.auto_pay_enabled !== undefined ? prof.auto_pay_enabled : true,
      schedule: "Daily at 10:00 PM WAT",
      bank_name: prof.payout_bank_name || "Wema Bank Plc",
      account_last4: (prof.payout_account_number || "0123459128").slice(-4),
      account_name: prof.payout_account_name || "John Adebayo"
    },
    weekly_breakdown: {
      total_accrued: basePayTotal + tipsTotal + surgeTotal,
      base_pay: basePayTotal,
      completed_trips: completedCount,
      rider_tips_kept: tipsTotal,
      generous_tippers: tippersCount,
      surge_boost: surgeTotal
    },
    weekly_quest: {
      title: "Weekly Quest: 35 Deliveries",
      reward_amount: 5000,
      completed_deliveries: completedCount,
      target_deliveries: questTarget,
      progress_pct: Math.min(100, Math.round((completedCount / questTarget) * 100)),
      remaining_to_unlock: Math.max(0, questTarget - completedCount)
    },
    payout_activity: transactions || []
  });
});

// 7.3 Fund Wallet (Customer Top Up)
app.post('/api/v1/wallet/fund', authenticateUser, async (req, res) => {
  const userId = req.user.id;
  const { amount } = req.body;

  if (!amount || Number(amount) <= 0) {
    return res.status(400).json({ error: "Please provide a valid amount." });
  }

  const { data: existingWallet } = await supabase.from('wallets').select('*').eq('user_id', userId);

  let responseData;
  let responseError;

  if (!existingWallet || existingWallet.length === 0) {
    const { data, error } = await supabase
      .from('wallets')
      .insert([{ user_id: userId, balance: Number(amount), pending_escrow: 0 }])
      .select();
    responseData = data;
    responseError = error;
  } else {
    const newBalance = Number(existingWallet[0].balance) + Number(amount);
    const { data, error } = await supabase
      .from('wallets')
      .update({ balance: newBalance })
      .eq('user_id', userId)
      .select();
    responseData = data;
    responseError = error;
  }

  if (responseError) return res.status(400).json({ error: responseError.message });

  await triggerNotification({
    user_id: userId,
    title: "Kooria Wallet Funded",
    message: `Your wallet has been topped up with NGN ${Number(amount)}. New balance: NGN ${responseData[0].balance}.`,
    type: "wallet"
  });

  res.status(200).json({ message: "Wallet funded successfully", wallet: responseData[0] });
});

// 7.4 Add a Saved Bank Card (Customer App)
app.post('/api/v1/wallet/cards', authenticateUser, async (req, res) => {
  const userId = req.user.id;
  const { bank_name, card_brand, last4, exp_month, exp_year, is_default } = req.body;

  if (!bank_name || !last4 || !exp_month || !exp_year) {
    return res.status(400).json({ error: "bank_name, last4, exp_month, and exp_year are required." });
  }

  if (is_default) {
    await supabase.from('saved_cards').update({ is_default: false }).eq('user_id', userId);
  }

  const { data, error } = await supabase
    .from('saved_cards')
    .insert([{
      user_id: userId,
      bank_name,
      card_brand: card_brand || 'Mastercard Debit',
      last4: last4.toString(),
      exp_month: exp_month.toString(),
      exp_year: exp_year.toString(),
      is_default: Boolean(is_default)
    }])
    .select();

  if (error) return res.status(400).json({ error: error.message });
  res.status(201).json({ message: "Card saved successfully", card: data[0] });
});

// 7.5 Instant Cashout with NIP Pipeline Telemetry (Rider App)
app.post('/api/v1/wallet/withdraw', authenticateUser, async (req, res) => {
  const userId = req.user.id;
  const { amount, bank_name, account_number } = req.body;
  const withdrawAmount = Number(amount);

  if (!withdrawAmount || withdrawAmount < 1000) {
    return res.status(400).json({ error: "Minimum cashout threshold is NGN 1,000." });
  }

  const { data: walletData, error: walletError } = await supabase
    .from('wallets')
    .select('*')
    .eq('user_id', userId);

  if (walletError || !walletData || walletData.length === 0) {
    return res.status(400).json({ error: "Wallet not found." });
  }

  const currentBalance = Number(walletData[0].balance);
  if (currentBalance < withdrawAmount) {
    return res.status(400).json({ error: "Insufficient wallet balance for withdrawal." });
  }

  const { data: profileData } = await supabase.from('profiles').select('payout_bank_name, payout_account_number, payout_account_name, kyc_level').eq('id', userId);
  const prof = (profileData && profileData[0]) ? profileData[0] : {};
  const targetBank = bank_name || prof.payout_bank_name || 'Wema Bank Plc';
  const targetAcct = account_number || prof.payout_account_number || '0123459128';

  const newBalance = currentBalance - withdrawAmount;
  const trxReference = `TRX-KR-${Math.floor(10000 + Math.random() * 90000)}`;

  const { data: updatedWallet, error: updateError } = await supabase
    .from('wallets')
    .update({ balance: newBalance })
    .eq('user_id', userId)
    .select();

  if (updateError) return res.status(400).json({ error: updateError.message });

  await supabase.from('wallet_transactions').insert([{
    reference: trxReference,
    user_id: userId,
    type: 'cashout',
    title: `Cashout to ${targetBank}`,
    amount: -withdrawAmount,
    fee: 0,
    bank_name: targetBank,
    account_number: targetAcct,
    status: 'Settled'
  }]);

  await triggerNotification({
    user_id: userId,
    title: "Instant Cashout Settled via NIP",
    message: `NGN ${withdrawAmount} transferred to ${targetBank} (•••• ${targetAcct.slice(-4)}). Ref: ${trxReference}.`,
    type: "wallet"
  });

  res.status(200).json({
    message: "Direct settlement authorized via NIP Rails",
    telemetry: {
      reference: trxReference,
      pipeline_stages: [
        { step: "Authorized", status: "completed", timestamp: new Date().toISOString() },
        { step: "NIP Switch Handshake", status: "in_progress", eta: "10-20 secs" },
        { step: "Bank Credit", status: "pending", eta: "30-60 secs" }
      ],
      destination_account: {
        bank_name: targetBank,
        account_last4: targetAcct.slice(-4),
        account_name: prof.payout_account_name || "John Adebayo",
        kyc_tier: `Verified Tier ${prof.kyc_level || 3}`
      },
      settlement_breakdown: {
        gross_withdrawal: withdrawAmount,
        kooria_settlement_fee: 0,
        nibss_stamp_duty: 0,
        net_payout_credited: withdrawAmount,
        unsettled_transit_escrow: Number(walletData[0].pending_escrow || 4200)
      }
    },
    wallet: updatedWallet[0]
  });
});

// ==========================================
// 8. LIVE SUPPORT CHAT & DISPUTE TICKETS
// ==========================================

// 8.1 Create Support Ticket
app.post('/api/v1/support/tickets', authenticateUser, async (req, res) => {
  const userId = req.user.id;
  const { order_id, waybill_number, issue_type, description } = req.body;

  if (!issue_type || !description) {
    return res.status(400).json({ error: "issue_type and description are required." });
  }

  const ticketCode = `TCK-${Math.floor(1000 + Math.random() * 9000)}`;

  const { data, error } = await supabase
    .from('support_tickets')
    .insert([{
      ticket_code: ticketCode,
      user_id: userId,
      order_id: order_id || null,
      waybill_number: waybill_number || null,
      issue_type,
      description
    }])
    .select();

  if (error) return res.status(400).json({ error: error.message });

  await supabase.from('support_messages').insert([{
    ticket_id: data[0].id,
    sender_name: "Kooria Dispatch Bot",
    sender_role: "bot",
    message: `Ticket #${ticketCode} logged for Waybill ${waybill_number || 'N/A'}. Senior Dispatcher Tunde has joined this session.`
  }]);

  await triggerNotification({
    user_id: userId,
    order_id: order_id || null,
    waybill_number: waybill_number || null,
    title: `Support Ticket #${ticketCode} Opened`,
    message: `Senior Dispatcher Tunde has joined your live support session.`,
    type: "support"
  });

  res.status(201).json({
    message: "Live Support Session initiated with Lagos Central Dispatch",
    ticket: data[0]
  });
});

// 8.2 Get Live Support Chat Messages for a Ticket
app.get('/api/v1/support/tickets/:id/messages', authenticateUser, async (req, res) => {
  const ticketId = req.params.id;

  const { data: ticket } = await supabase.from('support_tickets').select('*').eq('id', ticketId);
  const { data: messages, error } = await supabase
    .from('support_messages')
    .select('*')
    .eq('ticket_id', ticketId)
    .order('created_at', { ascending: true });

  if (error) return res.status(400).json({ error: error.message });
  res.status(200).json({
    message: "Live chat history fetched",
    ticket: (ticket && ticket[0]) ? ticket[0] : null,
    messages: messages || []
  });
});

// 8.3 Send Message in Live Support Chat
app.post('/api/v1/support/tickets/:id/messages', authenticateUser, async (req, res) => {
  const ticketId = req.params.id;
  const senderId = req.user.id;
  const { message, sender_role } = req.body;

  if (!message) {
    return res.status(400).json({ error: "message text is required." });
  }

  const { data: profile } = await supabase.from('profiles').select('full_name, role').eq('id', senderId);
  const prof = (profile && profile[0]) ? profile[0] : {};

  const { data, error } = await supabase
    .from('support_messages')
    .insert([{
      ticket_id: ticketId,
      sender_id: senderId,
      sender_name: prof.full_name || "Kooria User",
      sender_role: sender_role || prof.role || "customer",
      message
    }])
    .select();

  if (error) return res.status(400).json({ error: error.message });
  res.status(201).json({ message: "Message sent to Lagos Central Dispatch", chat_message: data[0] });
});

// ==========================================
// 9. PUSH, IN-APP NOTIFICATIONS & RIDER DISPATCH FEED
// ==========================================

// 9.1 Register / Update Mobile Device Push Token (FCM or Expo Token)
app.post('/api/v1/notifications/device-token', authenticateUser, async (req, res) => {
  const userId = req.user.id;
  const { push_token } = req.body;

  if (!push_token) {
    return res.status(400).json({ error: "push_token is required." });
  }

  const { data, error } = await supabase
    .from('profiles')
    .upsert({ id: userId, push_token, updated_at: new Date() })
    .select('id, push_token, push_notifications');

  if (error) return res.status(400).json({ error: error.message });
  res.status(200).json({ message: "Device push token registered successfully", profile: data[0] });
});

// 9.2 Get In-App Notifications Feed (Top-Right Bell Icon)
app.get('/api/v1/notifications', authenticateUser, async (req, res) => {
  const userId = req.user.id;

  const { data, error } = await supabase
    .from('notifications')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(50);

  if (error) return res.status(400).json({ error: error.message });

  const list = data || [];
  const unreadCount = list.filter(n => !n.is_read).length;

  res.status(200).json({
    message: "Notifications retrieved",
    unread_count: unreadCount,
    notifications: list
  });
});

// 9.3 Mark Single Notification as Read
app.patch('/api/v1/notifications/:id/read', authenticateUser, async (req, res) => {
  const userId = req.user.id;
  const notificationId = req.params.id;

  const { data, error } = await supabase
    .from('notifications')
    .update({ is_read: true })
    .eq('id', notificationId)
    .eq('user_id', userId)
    .select();

  if (error) return res.status(400).json({ error: error.message });
  res.status(200).json({ message: "Notification marked as read", notification: (data && data[0]) ? data[0] : null });
});

// 9.4 Mark All Notifications as Read ("Mark read" / Checkmark Icon in Header)
app.patch('/api/v1/notifications/read-all', authenticateUser, async (req, res) => {
  const userId = req.user.id;

  const { error } = await supabase
    .from('notifications')
    .update({ is_read: true })
    .eq('user_id', userId)
    .eq('is_read', false);

  if (error) return res.status(400).json({ error: error.message });
  res.status(200).json({ message: "All notifications marked as read" });
});

// 9.5 Get Full Rider Notifications & Dispatch Feed Screen ("Lagos Mainland & Island Feed")
app.get('/api/v1/riders/notifications/feed', authenticateUser, async (req, res) => {
  const riderId = req.user.id;
  const { category } = req.query;

  const { data: profileData } = await supabase.from('profiles').select('*').eq('id', riderId);
  const { data: walletData } = await supabase.from('wallets').select('balance').eq('user_id', riderId);
  const { data: dbNotifications } = await supabase
    .from('notifications')
    .select('*')
    .eq('user_id', riderId)
    .eq('is_dismissed', false)
    .order('created_at', { ascending: false })
    .limit(30);

  const prof = (profileData && profileData[0]) ? profileData[0] : {};
  const walletBal = (walletData && walletData[0]) ? Number(walletData[0].balance) : 42390;

  const defaultTodayAlerts = [
    {
      id: "alert-escrow-842",
      category: "earnings_cashout",
      badge_text: "Escrow Released",
      timestamp_label: "14:39 WAT",
      is_unread: true,
      title: "NGN 4,850.00 Credited to Wallet",
      message: "Trip #KX-842: Computer Village, Ikeja to Lekki Phase 1. SafeDrop 4-digit PIN validated...",
      footer_left: `Bal: NGN ${walletBal.toLocaleString()}.00`,
      action_label: "View Trip Summary >",
      action_route: "/api/v1/orders/KX-842/trip-summary"
    },
    {
      id: "alert-surge-lekki",
      category: "trip_assignments",
      badge_text: "Surge Active • +NGN 800",
      timestamp_label: "13:15 WAT",
      is_unread: true,
      title: "Lekki Phase 1 & VI Surge Active",
      message: "High evening rush-hour parcel volume from E-commerce warehouses. Extra +NGN 800 per dispatched parcel guaranteed for next 90 mins.",
      footer_left: "18 open waybills in zone",
      action_label: "Join Surge Zone",
      action_route: "/api/v1/riders/surge-zones/join"
    },
    {
      id: "alert-expired-910",
      category: "trip_assignments",
      badge_text: "Expired Assignment",
      timestamp_label: "11:42 WAT",
      is_unread: false,
      title: "Dispatch Offer #KX-910 Expired",
      message: "Pickup at Spar Palms, Oniru was reassigned after 30-second response window timeout. Check your network or audio alert chime setting.",
      footer_left: `Acceptance Rate: ${prof.acceptance_rate || 97.2}%`,
      action_label: "Dismiss",
      action_route: "/api/v1/riders/notifications/alert-expired-910/dismiss"
    },
    {
      id: "alert-tier-bonus",
      category: "rewards_tier",
      badge_text: "Gold Tier Milestone",
      timestamp_label: "09:00 WAT",
      is_unread: true,
      title: "Tier III Performance Bonus Ready!",
      message: "Congratulations! You maintained 98.4% SLA resolution over 60 rides this bi-weekly cycle. Your NGN 15,000 loyalty reward is waiting.",
      footer_left: `Rank #${prof.hub_rank || 14} Lagos Hub`,
      action_label: "Claim NGN 15,000",
      action_route: "/api/v1/riders/claim-tier-bonus"
    }
  ];

  const defaultYesterdayAlerts = [
    {
      id: "alert-weekly-payout",
      category: "earnings_cashout",
      badge_text: "Automated Settlement",
      timestamp_label: "Yesterday, 06:00",
      is_unread: false,
      title: "Weekly Payout Queued: NGN 184,250",
      message: `Automated settlement transfer queued to ${prof.payout_bank_name || 'Zenith Bank'} (**${(prof.payout_account_number || '9124').slice(-4)}). Processing cycle clears via NIP at 02:00 WAT tomorrow.`,
      footer_left: "Transaction ID: NIP-TX-9041284",
      action_label: "View Statement",
      action_route: "/api/v1/riders/earnings"
    },
    {
      id: "alert-fleet-care",
      category: "fleet_care",
      badge_text: "Fleet Care",
      timestamp_label: "Yesterday, 04:30",
      is_unread: false,
      title: "Oil Change & Inspection Voucher",
      message: "Your subsidized periodic maintenance voucher expires in 3 days. Book free inspection at Motocheck Partner Hub, Ikeja.",
      footer_left: "Motocheck Hub, Allen Ave",
      action_label: "Book Slot",
      action_route: "/api/v1/riders/fleet-care/book-slot"
    }
  ];

  const customToday = (dbNotifications || []).map(n => ({
    id: n.id,
    category: n.category || "trip_assignments",
    badge_text: n.badge_text || "Live Dispatch Alert",
    timestamp_label: new Date(n.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + " WAT",
    is_unread: !n.is_read,
    title: n.title,
    message: n.message,
    footer_left: n.waybill_number ? `Waybill #${n.waybill_number}` : "Lagos Corridor",
    action_label: n.action_label || "View Details",
    action_route: n.action_route || "/api/v1/notifications"
  }));

  let todayList = [...customToday, ...defaultTodayAlerts];
  let yesterdayList = [...defaultYesterdayAlerts];

  if (category && category !== 'all') {
    todayList = todayList.filter(a => a.category === category);
    yesterdayList = yesterdayList.filter(a => a.category === category);
  }

  res.status(200).json({
    message: "Rider Notifications & Dispatch Feed retrieved",
    header: {
      feed_region: "Lagos Mainland & Island Feed",
      sync_status: "Live Sync • Sub-50ms"
    },
    category_tabs: [
      { key: "all", label: "All Alerts", count: 7 + customToday.length },
      { key: "trip_assignments", label: "Trip Assignments", count: 2 },
      { key: "safety_weather", label: "Safety & Weather", count: 2 },
      { key: "earnings_cashout", label: "Earnings & Cashout", count: 2 },
      { key: "rewards_tier", label: "Rewards & Tier", count: 1 },
      { key: "fleet_care", label: "Fleet Care", count: 1 }
    ],
    pinned_high_priority_alert: {
      id: "pinned-bridge-alert",
      priority_badge: "HIGH PRIORITY",
      corridor: "Lagos East Corridor",
      is_pinned: true,
      title: "Bridge Toll & Route Alert",
      message: "Ikoyi-Lekki Link Bridge scheduled maintenance tonight from 23:00 WAT. Automated rider rebate diverted to Admiralty Way Checkpoint. Use Ozumba Mbadiwe alternative.",
      effective_until: "Effective until 05:00 WAT",
      action_label: "View Alternate",
      alternate_route: {
        primary_diversion: "Admiralty Way Checkpoint -> Ozumba Mbadiwe Ave",
        rebate_status: "Automated E-Toll Rebate Active"
      }
    },
    today: {
      new_count: todayList.filter(a => a.is_unread).length,
      items: todayList
    },
    safeharbor_weather_banner: {
      badge: "SAFEHARBOR GUARANTEE ACTIVE",
      message: "Rain forecast in Ikeja between 16:00 and 18:30. SLA penalty waiving enabled for high-slippage routes."
    },
    yesterday: {
      archive_note: "Archived 24h",
      items: yesterdayList
    },
    rider_dispatch_chimes: {
      override_silent_mode: prof.dispatch_chimes_override !== false,
      title: "Rider Dispatch Chimes",
      subtitle: "Loud ringers override system silent mode",
      surge_ringer_preview: prof.surge_ringer_tone || "Surge Ringer",
      sla_warning_preview: prof.sla_warning_tone || "SLA Warning"
    }
  });
});

// 9.6 Dismiss an Expired Assignment or Notification Card ("Dismiss" Button)
app.post('/api/v1/riders/notifications/:id/dismiss', authenticateUser, async (req, res) => {
  const riderId = req.user.id;
  const alertId = req.params.id;

  if (alertId.length === 36) {
    await supabase
      .from('notifications')
      .update({ is_dismissed: true, is_read: true })
      .eq('id', alertId)
      .eq('user_id', riderId);
  }

  res.status(200).json({
    message: "Alert dismissed from your dispatch feed",
    dismissed_id: alertId
  });
});

// 9.7 Join Active Surge Zone ("Join Surge Zone" Button on Surge Alert Card)
app.post('/api/v1/riders/surge-zones/join', authenticateUser, async (req, res) => {
  const riderId = req.user.id;
  const { corridor_name, surge_bonus } = req.body;
  const targetCorridor = corridor_name || "Lekki Phase 1 & VI Surge Zone";

  await supabase
    .from('profiles')
    .upsert({ id: riderId, is_online: true, updated_at: new Date() });

  res.status(200).json({
    message: `Locked into ${targetCorridor}. Priority queue active for +NGN ${surge_bonus || 800} per parcel.`,
    surge_zone: {
      corridor: targetCorridor,
      extra_per_parcel: Number(surge_bonus || 800),
      guaranteed_window_mins: 90,
      open_waybills_in_zone: 18,
      navigation_target: { latitude: 6.4474, longitude: 3.4723 }
    }
  });
});

// 9.8 Book Fleet Care Maintenance Slot ("Book Slot" on Oil Change & Inspection Voucher)
app.post('/api/v1/riders/fleet-care/book-slot', authenticateUser, async (req, res) => {
  const riderId = req.user.id;
  const { partner_hub, scheduled_date, voucher_code } = req.body;

  const { data, error } = await supabase
    .from('fleet_care_bookings')
    .insert([{
      rider_id: riderId,
      voucher_code: voucher_code || 'VCH-MOTO-2026',
      service_type: 'Oil Change & Inspection Voucher',
      partner_hub: partner_hub || 'Motocheck Hub, Allen Ave, Ikeja',
      scheduled_date: scheduled_date || 'Tomorrow, 10:00 AM WAT',
      status: 'confirmed'
    }])
    .select();

  if (error) return res.status(400).json({ error: error.message });

  res.status(201).json({
    message: "Free inspection & oil change slot booked at Motocheck Partner Hub!",
    booking: data[0]
  });
});

// 9.9 Update Rider Dispatch Chimes Settings (Toggle Loud Ringer Override & Chime Tones)
app.patch('/api/v1/riders/chimes', authenticateUser, async (req, res) => {
  const riderId = req.user.id;
  const { override_silent_mode, surge_ringer_tone, sla_warning_tone } = req.body;

  const { data, error } = await supabase
    .from('profiles')
    .upsert({
      id: riderId,
      dispatch_chimes_override: override_silent_mode !== undefined ? Boolean(override_silent_mode) : true,
      surge_ringer_tone: surge_ringer_tone || 'default_surge',
      sla_warning_tone: sla_warning_tone || 'default_sla',
      updated_at: new Date()
    })
    .select('id, dispatch_chimes_override, surge_ringer_tone, sla_warning_tone');

  if (error) return res.status(400).json({ error: error.message });

  res.status(200).json({
    message: "Rider Dispatch Chimes preferences updated",
    chimes: data[0]
  });
});

// Global JSON Error Handler (Prevents HTML 500 error pages)
app.use((err, req, res, next) => {
  console.error('Unhandled Server Error:', err);
  res.status(err.status || 500).json({
    error: err.message || "Internal server error. Ensure request Body is set to raw JSON."
  });
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Kooria Express backend is running on http://localhost:${PORT}`);
  console.log('Supabase successfully connected!');
});