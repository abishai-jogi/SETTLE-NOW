export async function outstandingPaise(client,id,from_user,to_user) {
      const outstanding = await client.query(
        `SELECT COALESCE(SUM(delta),0) AS remaining FROM (
           SELECT CASE WHEN ep.user_id=$2 THEN ep.share_cents ELSE -ep.share_cents END AS delta
           FROM expenses e JOIN expense_participants ep ON ep.expense_id=e.id
           WHERE e.room_id=$1 AND NOT e.is_deleted AND NOT ep.is_deleted
             AND ((ep.user_id=$2 AND e.paid_by=$3) OR (ep.user_id=$3 AND e.paid_by=$2))
           UNION ALL
           SELECT CASE WHEN from_user=$2 THEN -amount_cents ELSE amount_cents END
           FROM settlements WHERE room_id=$1 AND NOT is_deleted AND status IN ('COMPLETED','PENDING')
             AND ((from_user=$2 AND to_user=$3) OR (from_user=$3 AND to_user=$2))
         ) entries`, [id, from_user, to_user]
      );
  return Number(outstanding.rows[0].remaining);
}

export async function hasClaim(client,room,a,b) {
  const result=await client.query(`SELECT 1 FROM upi_claims WHERE room_id=$1 AND state='WAITING'
    AND ((payer=$2 AND recipient=$3) OR (payer=$3 AND recipient=$2))`,[room,a,b]);
  return result.rowCount>0;
}
