import { NextRequest, NextResponse } from 'next/server';
import { config as appConfig } from '@/lib/config';

// Rutas de SOLO LECTURA accesibles por el dashboard externo con STATS_API_KEY.
// La API key solo se acepta en GET: cualquier mutación cae a requerir sesión.
const API_KEY_PATHS = [
  '/api/stats/',
  '/api/picking/audit',
  '/api/picking/users',
  '/api/picking/history',
  '/api/picking/orders-count',
  '/api/gestion',
];

// Separación de capacidades por rol.
// Preparación (olas/gestión): la operan picker y ecommerce; el admin entra a todo.
// Los usuarios viejos con rol 'store' (ya no hay tiendas) no entran.
const GESTION_PATHS = [
  '/gestion',
  '/olas',
  '/faltantes',
  '/despacho',
  '/api/gestion',
  '/api/picking/waves',
  '/api/picking/ml-label',
];
const GESTION_ROLES = new Set(['picker', 'ecommerce', 'admin']);

// Nota: la entrega de retiro en fábrica (/api/picking/deliver) la valida el
// propio handler (rol del PIN + tipo de envío), no el middleware.

function isGestionPath(pathname: string): boolean {
  return GESTION_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

// Rutas públicas que no necesitan autenticación.
const PUBLIC_PATHS = [
  '/login',
  '/offline',
  '/api/picking/login',
  '/icon.svg',
  '/apple-icon.svg',
  '/favicon.ico',
  '/manifest.webmanifest',
  '/sw.js',
  '/icons/',
];

// HMAC con Web Crypto API. (Next 16 renombró `middleware.ts` a `proxy.ts`; corre en Node.)
async function hmacSign(data: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(appConfig.sessionSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(data));
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Comparación en tiempo constante (evita timing oracle sobre la firma). */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

async function verifyToken(token: string): Promise<{ userId: string; role: string } | null> {
  try {
    const decoded = atob(token);
    const parts = decoded.split(':');
    if (parts.length !== 4) return null;
    const [userId, role, expiresStr, signature] = parts;
    const expires = parseInt(expiresStr, 10);
    if (!expires || Date.now() > expires) return null;
    const expectedSig = await hmacSign(`${userId}:${role}:${expiresStr}`);
    if (!constantTimeEqual(signature, expectedSig)) return null;
    return { userId, role };
  } catch {
    return null;
  }
}

/** Resuelve el origin permitido para CORS según la allowlist (nunca '*'). */
function corsOriginFor(request: NextRequest): string | null {
  const origin = request.headers.get('origin');
  if (!origin) return null;
  return appConfig.statsCorsOrigins.includes(origin) ? origin : null;
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const method = request.method;

  // Rutas públicas
  if (PUBLIC_PATHS.some((p) => pathname.startsWith(p))) {
    return NextResponse.next();
  }

  // La raíz la resuelve el page.tsx: depósito logueado → su home; resto → login.
  if (pathname === '/') {
    return NextResponse.next();
  }

  // Estáticos de Next.js y recursos
  if (
    pathname.startsWith('/_next') ||
    pathname.startsWith('/favicon') ||
    pathname.includes('.')
  ) {
    return NextResponse.next();
  }

  // MCP de agentes de Medusa (11/12/2026): SOLO GET y SOLO con AGENTES_API_KEY
  // (Bearer). Llave propia: no abre ninguna otra ruta. Sin la variable, 401.
  if (pathname.startsWith('/api/agentes/')) {
    const llave = appConfig.agentesApiKey;
    const auth = request.headers.get('authorization') || '';
    const dada = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (method === 'GET' && llave && dada && constantTimeEqual(dada, llave)) {
      return NextResponse.next();
    }
    return NextResponse.json({ success: false, error: 'No autorizado' }, { status: 401 });
  }

  // Endpoints de lectura para dashboard externo / admin interno.
  if (API_KEY_PATHS.some((p) => pathname.startsWith(p))) {
    const allowedOrigin = corsOriginFor(request);

    // CORS preflight
    if (method === 'OPTIONS') {
      const headers: Record<string, string> = {
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'x-publishable-api-key, Authorization, Content-Type',
        'Access-Control-Max-Age': '86400',
      };
      if (allowedOrigin) headers['Access-Control-Allow-Origin'] = allowedOrigin;
      return new NextResponse(null, { status: 200, headers });
    }

    // La STATS_API_KEY SOLO autoriza lecturas (GET). Las mutaciones requieren sesión.
    const apiKey = request.headers.get('x-publishable-api-key');
    if (method === 'GET' && apiKey && apiKey === appConfig.statsApiKey) {
      const response = NextResponse.next();
      if (allowedOrigin) response.headers.set('Access-Control-Allow-Origin', allowedOrigin);
      return response;
    }

    // Fallback: sesión activa (admin interno). El rol fino lo valida el handler.
    const sessionCookie = request.cookies.get('picking-session');
    if (sessionCookie?.value) {
      const session = await verifyToken(sessionCookie.value);
      if (session) {
        // Solo los roles de depósito operan preparación (gestión/olas).
        if (isGestionPath(pathname) && !GESTION_ROLES.has(session.role)) {
          return NextResponse.json({ success: false, error: 'No autorizado para este recurso' }, { status: 403 });
        }
        const response = NextResponse.next();
        if (allowedOrigin) response.headers.set('Access-Control-Allow-Origin', allowedOrigin);
        return response;
      }
    }

    return NextResponse.json({ success: false, error: 'No autorizado' }, { status: 401 });
  }

  // Resto: requiere cookie de sesión.
  const sessionCookie = request.cookies.get('picking-session');
  if (!sessionCookie?.value) {
    if (pathname.startsWith('/api/')) {
      return NextResponse.json({ success: false, error: 'No autenticado' }, { status: 401 });
    }
    const loginUrl = new URL('/login', request.url);
    loginUrl.searchParams.set('from', pathname);
    return NextResponse.redirect(loginUrl);
  }

  const session = await verifyToken(sessionCookie.value);
  if (!session) {
    if (pathname.startsWith('/api/')) {
      return NextResponse.json({ success: false, error: 'Sesion expirada' }, { status: 401 });
    }
    const loginUrl = new URL('/login', request.url);
    loginUrl.searchParams.set('from', pathname);
    const response = NextResponse.redirect(loginUrl);
    response.cookies.set('picking-session', '', { maxAge: 0, path: '/' });
    return response;
  }

  // Proteger páginas admin (las APIs admin validan rol en el handler).
  if (pathname.startsWith('/admin') && session.role !== 'admin') {
    const loginUrl = new URL('/login', request.url);
    loginUrl.searchParams.set('error', 'admin');
    return NextResponse.redirect(loginUrl);
  }

  // Preparación (gestión/olas): solo roles de depósito.
  if (isGestionPath(pathname) && !GESTION_ROLES.has(session.role)) {
    if (pathname.startsWith('/api/')) {
      return NextResponse.json({ success: false, error: 'No autorizado para este recurso' }, { status: 403 });
    }
    return NextResponse.redirect(new URL('/login', request.url));
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next/static|_next/image).*)'],
};
