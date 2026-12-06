-- Polymarket (N12) is dropped from the project. Its tables (001_init.sql, 035_polymarket.sql) had no other reader or writer.
DROP TABLE IF EXISTS poly_fills, poly_positions, poly_float_ledger, poly_orders, bridge_transfers;
