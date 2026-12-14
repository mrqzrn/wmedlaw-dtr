import { createServerClient } from '@/lib/supabase/server';
import { createEncryptedResponse, parseEncryptedRequest, authenticateApiRequest } from '@/lib/crypto-server';

export const dynamic = 'force-dynamic';

/**
 * Employee confirms that the bank deposit for one of their PAID payment records has been received.
 * The timestamp is always set server-side. The call is idempotent: if the record was already
 * confirmed, the original timestamp is returned unchanged.
 */
export async function POST(request: Request) {
  try {
    const supabaseServer = createServerClient();
    const auth = await authenticateApiRequest(request, supabaseServer);
    if (auth.error || !auth.user) {
      return createEncryptedResponse({ error: 'Unauthorized: Authentication required.' }, 401);
    }

    const body = await parseEncryptedRequest<{ payment_id?: string }>(request);
    const paymentId = String(body?.payment_id || '').trim();
    if (!paymentId) {
      return createEncryptedResponse({ error: 'payment_id is required.' }, 400);
    }

    const { data: payment, error: fetchErr } = await supabaseServer
      .from('payments')
      .select('id, user_id, status, gross_amount, reference_no, pay_period_id, month, deposit_received_at')
      .eq('id', paymentId)
      .maybeSingle();

    if (fetchErr) {
      return createEncryptedResponse({ error: fetchErr.message }, 400);
    }
    if (!payment) {
      return createEncryptedResponse({ error: 'Payment record not found.' }, 404);
    }

    // Only the employee who owns the payment record may confirm receipt of its deposit.
    const ownerCandidates = [auth.user.id, auth.profile?.id]
      .filter(Boolean)
      .map((v) => String(v).toLowerCase());
    if (!ownerCandidates.includes(String(payment.user_id || '').toLowerCase())) {
      return createEncryptedResponse(
        { error: 'Forbidden: You can only confirm deposits for your own payments.' },
        403
      );
    }

    if (payment.status !== 'paid') {
      return createEncryptedResponse(
        { error: 'This payment has not been marked as paid yet, so the deposit cannot be confirmed.' },
        409
      );
    }

    if (payment.deposit_received_at) {
      return createEncryptedResponse({
        success: true,
        already_confirmed: true,
        payment_id: payment.id,
        deposit_received_at: payment.deposit_received_at,
      });
    }

    const confirmedAt = new Date().toISOString();
    const { data: updated, error: updateErr } = await supabaseServer
      .from('payments')
      .update({ deposit_received_at: confirmedAt, updated_at: confirmedAt })
      .eq('id', payment.id)
      .eq('status', 'paid')
      .is('deposit_received_at', null)
      .select('id, deposit_received_at')
      .maybeSingle();

    if (updateErr) {
      return createEncryptedResponse({ error: updateErr.message }, 400);
    }

    // Lost a race with a concurrent confirmation (or the status changed); return the current value.
    if (!updated) {
      const { data: current } = await supabaseServer
        .from('payments')
        .select('id, status, deposit_received_at')
        .eq('id', payment.id)
        .maybeSingle();
      if (current?.deposit_received_at) {
        return createEncryptedResponse({
          success: true,
          already_confirmed: true,
          payment_id: current.id,
          deposit_received_at: current.deposit_received_at,
        });
      }
      return createEncryptedResponse(
        { error: 'The payment status changed before your confirmation was saved. Please refresh and try again.' },
        409
      );
    }

    const actorName =
      `${auth.profile?.first_name || ''} ${auth.profile?.last_name || ''}`.trim() ||
      auth.user.email ||
      'Employee';
    try {
      await supabaseServer.from('audit_logs').insert({
        id: `audit-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        actor_id: auth.user.id,
        actor_name: actorName,
        actor_role: auth.profile?.role || 'employee',
        action: 'PAYMENT_DEPOSIT_RECEIVED',
        entity_type: 'payment',
        entity_id: payment.id,
        details: `${actorName} confirmed bank deposit received for payment ${payment.id}${
          payment.reference_no ? ` (Ref: ${payment.reference_no})` : ''
        }, amount ₱${Number(payment.gross_amount || 0).toFixed(2)}.`,
        after: { deposit_received_at: updated.deposit_received_at },
        is_system_scope: false,
        created_at: confirmedAt,
      });
    } catch {
      // audit failure should not block the confirmation
    }

    return createEncryptedResponse({
      success: true,
      payment_id: updated.id,
      deposit_received_at: updated.deposit_received_at,
    });
  } catch (err: any) {
    return createEncryptedResponse(
      { error: err?.message || 'Failed to confirm deposit' },
      500
    );
  }
}
