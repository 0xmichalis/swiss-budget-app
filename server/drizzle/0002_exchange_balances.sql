CREATE TABLE `exchange_accounts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`exchange` text NOT NULL,
	`last_synced` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `exchange_accounts_exchange_unique` ON `exchange_accounts` (`exchange`);--> statement-breakpoint
CREATE TABLE `exchange_balances` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`account_id` integer NOT NULL,
	`asset` text NOT NULL,
	`symbol` text NOT NULL,
	`kind` text NOT NULL,
	`quantity` real NOT NULL,
	`price_chf` real,
	`value_chf` real,
	FOREIGN KEY (`account_id`) REFERENCES `exchange_accounts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_exchange_balances_unique` ON `exchange_balances` (`account_id`,`asset`);