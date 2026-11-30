import { redirect } from 'next/navigation';
import { getSession } from '@/lib/session';
import HomeScreen from './HomeScreen';

const DEPOSITO_ROLES = ['picker', 'ecommerce', 'admin'];

export default async function HomePage() {
  const session = await getSession();
  // Usuario de depósito ya logueado → su home directo; si no, al login.
  if (session && DEPOSITO_ROLES.includes(session.role)) {
    return <HomeScreen />;
  }
  redirect('/login');
}
