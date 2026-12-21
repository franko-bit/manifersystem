# MANIFER

## Keep printing operations moving.

**MANIFER is the operations hub built for printing houses.** It brings inventory, stock movements, exit slips, customer payments, and production requests into one clear workflow—so teams can spend less time chasing records and more time getting work done.

### The challenge

When stock and transactions are tracked in separate places, it is harder to know what is available, who has received materials, and which customer balances still need attention. An unreliable internet connection can slow the store down even further.

### The MANIFER solution

One shared workspace gives each person the right view of the work:

- **Boss:** See stock, activity, and reports at a glance.
- **Manager (Production Lead):** Manage production jobs and submit internal requests for the materials they need.
- **Storekeeper:** Manage inventory, issue stock, and record customer payments.

### How the platform works

1. **Start with the team.** The Boss signs in and creates accounts with one of the three roles. Access to stock and payments follows each person's role.
2. **Prepare the store.** The Storekeeper adds products, records incoming stock, and maintains product prices and low-stock levels.
3. **Move work forward.** The Manager creates internal production requests. The Storekeeper creates customer exit slips and records payments; unpaid balances remain visible for follow-up. A production request that exceeds available stock is marked pending and does not deduct stock.
4. **Keep the store moving offline.** While online, the Storekeeper refreshes stock to prepare an offline allowance. When disconnected, the Storekeeper can record stock-ins and stock-outs; stock-outs are limited by the prepared allowance. The app saves each movement as a separate event and syncs the queue when it reconnects.
5. **Review operations.** The Boss sees the current synchronized stock and reports. The Storekeeper can review synced movements and resolve stock conflicts; reviews and any quantity corrections are retained in the audit trail.

### Reliability and offline boundaries

- Server-side role checks and Firestore transactions protect stock, exit slips, and payments.
- Offline changes are queued as individual events with unique IDs. Sync is chronological and retries are idempotent, so a retried event is not applied twice.
- If offline activity causes a negative balance or exceeds its allowance, the event is kept and flagged for Storekeeper review rather than silently discarded.
- The default offline allowance is up to 60% of available stock, subject to stock reserved for other Storekeepers. The business setting can be adjusted.
- Offline sales are only available after the Storekeeper prepares an allowance while online. The Boss sees synchronized figures; movements still waiting on a device are not included until that device reconnects.
- The installable web app caches its application shell for offline launch. Offline stock operations require a saved product snapshot and a previously prepared allowance; queued movements remain on the device until they can sync.

For a complete operating cycle: the Storekeeper receives stock, the Manager requests production materials or the Storekeeper creates a customer exit slip, payments are recorded, and the Boss reviews the updated synchronized activity.

### The value

- **More visibility:** Keep inventory and transactions together.
- **Clearer accountability:** Track stock movements and exit slips.
- **Smoother operations:** Keep approved store work moving through network interruptions.
- **Role clarity:** Give each team member focused responsibilities.

## MANIFER

### Know your stock. Follow every movement. Keep work moving.

## Team accounts

[ourligternow@gmail.com](mailto:ourligternow@gmail.com) | Boss

[alexrusanganwa888@gmail.com](mailto:alexrusanganwa888@gmail.com) | Storekeeper

[mukizaprince7@gmail.com](mailto:mukizaprince7@gmail.com) | Manager (Production Lead)
