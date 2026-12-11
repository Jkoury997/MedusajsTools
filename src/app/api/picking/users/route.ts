import { NextRequest, NextResponse } from 'next/server';
import { getEm } from '@/lib/db';
import { User } from '@/lib/entities';
import { audit } from '@/lib/audit';
import { hashPin, pinLookupHashes, encryptPin, decryptPin } from '@/lib/pin';
import { requireRole, getSession } from '@/lib/session';
import { actorFromSession } from '@/lib/actor';
import { normalizeRole, isAdminPin } from '@/lib/user-roles';
import { errorResponse } from '@/lib/http';

// GET /api/picking/users - Listar usuarios
export async function GET(req: NextRequest) {
  try {
    const em = await getEm();
    const includeInactive = req.nextUrl.searchParams.get('all') === 'true';

    // El PIN descifrado SOLO se devuelve a un admin logueado (nunca a la stats key).
    const session = await getSession();
    const isAdmin = session?.role === 'admin';

    const filter = includeInactive ? {} : { active: true };
    const found = await em.find(User, filter, { orderBy: { name: 'ASC' } });
    const users = found.map(({ pin: _pin, pinEnc, ...rest }) => ({
      ...rest,
      // null = usuario migrado sin PIN visible aún (se revela cuando hace login o lo reseteás)
      pin: isAdmin ? decryptPin(pinEnc) : undefined,
    }));

    return NextResponse.json({ success: true, users });
  } catch (error) {
    return errorResponse(error);
  }
}

// POST /api/picking/users - Crear usuario
export async function POST(req: NextRequest) {
  try {
    const session = await requireRole('admin');
    const em = await getEm();
    const actor = await actorFromSession(em, session);
    const { name, pin, role } = await req.json();

    if (!name?.trim()) {
      return NextResponse.json(
        { success: false, error: 'El nombre es requerido' },
        { status: 400 }
      );
    }

    if (!pin || !/^\d{4,6}$/.test(pin)) {
      return NextResponse.json(
        { success: false, error: 'El PIN debe ser de 4 a 6 dígitos' },
        { status: 400 }
      );
    }

    // Verificar que el PIN no exista
    const existing = await em.findOne(User, { pin: { $in: pinLookupHashes(pin) } });
    if (existing || isAdminPin(pin)) {
      return NextResponse.json(
        { success: false, error: 'Este PIN ya está en uso' },
        { status: 400 }
      );
    }

    // Ya no hay tiendas: picker, ecommerce o admin.
    const userRole = normalizeRole(role);

    const user = em.create(User, {
      name: name.trim(),
      pin: hashPin(pin),
      pinEnc: encryptPin(pin),
      active: true,
      role: userRole,
    });
    await em.persistAndFlush(user);

    audit({
      action: 'user_create',
      userName: actor.userName,
      userId: actor.userId,
      details: `Usuario creado: ${user.name} (${userRole})`,
      metadata: { newUserId: user.id, newUserName: user.name, role: userRole },
    });

    return NextResponse.json({
      success: true,
      user: {
        id: user.id,
        name: user.name,
        active: user.active,
        createdAt: user.createdAt,
      },
    }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}
