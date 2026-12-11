import { NextRequest, NextResponse } from 'next/server';
import { getEm } from '@/lib/db';
import { audit } from '@/lib/audit';
import { createSessionToken, SESSION_DURATION } from '@/lib/auth';
import { identifyByPin } from '@/lib/pin-auth';
import { getClientIp, isLoginBlocked, registerFailedLogin, blockedMessage } from '@/lib/rate-limit';

if (!process.env.ADMIN_PIN) {
  console.warn('[Security] ADMIN_PIN no configurado. El PIN maestro de admin está deshabilitado.');
}

// POST /api/picking/login - Login con PIN
export async function POST(req: NextRequest) {
  try {
    const em = await getEm();
    const ip = getClientIp(req);

    // Límite de PIN fallidos (en la base: vale para todas las instancias de Vercel).
    const limited = await isLoginBlocked(em, ip);
    if (limited.blocked) {
      return NextResponse.json({ success: false, error: blockedMessage(limited) }, { status: 429 });
    }

    const { pin } = await req.json();
    if (typeof pin !== 'string' || pin.length < 4) {
      return NextResponse.json({ success: false, error: 'PIN requerido (4-6 dígitos)' }, { status: 400 });
    }

    const who = await identifyByPin(em, pin);
    if (!who) {
      await registerFailedLogin(em, ip, 'login');
      return NextResponse.json({ success: false, error: 'PIN incorrecto' }, { status: 401 });
    }

    const isSecure = req.headers.get('x-forwarded-proto') === 'https' || req.url.startsWith('https');
    const token = createSessionToken(who.userId, who.role);
    const response = NextResponse.json({
      success: true,
      user: { id: who.userId, name: who.name, role: who.role },
    });
    response.cookies.set('picking-session', token, {
      httpOnly: true,
      secure: isSecure,
      sameSite: 'lax',
      maxAge: SESSION_DURATION / 1000,
      path: '/',
    });
    audit({
      action: 'login',
      userName: who.name,
      userId: who.user ? who.userId : undefined,
      details: `Login como ${who.role}`,
    });
    return response;
  } catch (error) {
    console.error('[login] Error:', error);
    return NextResponse.json({ success: false, error: 'Error del servidor' }, { status: 500 });
  }
}

// DELETE /api/picking/login - Logout
export async function DELETE(req: NextRequest) {
  const isSecure = req.headers.get('x-forwarded-proto') === 'https' || req.url.startsWith('https');
  const response = NextResponse.json({ success: true });
  response.cookies.set('picking-session', '', {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'lax',
    maxAge: 0,
    path: '/',
  });
  return response;
}
