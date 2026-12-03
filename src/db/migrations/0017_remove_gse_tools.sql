PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_cold_client_installations` (
	`app_id` integer PRIMARY KEY NOT NULL,
	`loader_architecture` text NOT NULL,
	`executable_relative_path` text NOT NULL,
	`steam_api_relative_path` text,
	`launch_arguments` text NOT NULL,
	`launch_argument_source` text,
	`gbe_asset_id` integer NOT NULL,
	`managed_core_files` text NOT NULL,
	`configured_at` integer NOT NULL,
	FOREIGN KEY (`app_id`) REFERENCES `library`(`app_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "cold_client_installations_app_id_valid" CHECK("app_id" > 0 AND "app_id" <= 4294967295),
	CONSTRAINT "cold_client_installations_loader_architecture_valid" CHECK("loader_architecture" IN ('x86', 'x64')),
	CONSTRAINT "cold_client_installations_executable_path_valid" CHECK("executable_relative_path" <> ''),
	CONSTRAINT "cold_client_installations_steam_api_path_valid" CHECK("steam_api_relative_path" IS NULL OR "steam_api_relative_path" <> ''),
	CONSTRAINT "cold_client_installations_architecture_consistent" CHECK("loader_architecture" = 'x64' OR "steam_api_relative_path" IS NOT NULL),
	CONSTRAINT "cold_client_installations_launch_source_valid" CHECK("launch_argument_source" IS NULL OR "launch_argument_source" <> ''),
	CONSTRAINT "cold_client_installations_gbe_asset_id_valid" CHECK("gbe_asset_id" > 0),
	CONSTRAINT "cold_client_installations_managed_core_files_valid" CHECK(json_valid("managed_core_files") AND json_type("managed_core_files") = 'array' AND json_array_length("managed_core_files") > 0),
	CONSTRAINT "cold_client_installations_configured_at_valid" CHECK("configured_at" >= 0)
);
--> statement-breakpoint
INSERT INTO `__new_cold_client_installations`("app_id", "loader_architecture", "executable_relative_path", "steam_api_relative_path", "launch_arguments", "launch_argument_source", "gbe_asset_id", "managed_core_files", "configured_at") SELECT "app_id", "loader_architecture", "executable_relative_path", "steam_api_relative_path", "launch_arguments", "launch_argument_source", "gbe_asset_id", "managed_core_files", "configured_at" FROM `cold_client_installations`;--> statement-breakpoint
DROP TABLE `cold_client_installations`;--> statement-breakpoint
ALTER TABLE `__new_cold_client_installations` RENAME TO `cold_client_installations`;--> statement-breakpoint
PRAGMA foreign_keys=ON;
