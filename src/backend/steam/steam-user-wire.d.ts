declare module 'steam-user/protobufs/generated/_load.js' {
  export const CMsgClientGetUserStats: {
    encode(message: {
      game_id: string
      crc_stats: number
      schema_local_version: number
      steam_id_for_user: string
    }): { finish(): Uint8Array }
  }
  interface UserStatsResponse {
    game_id?: unknown
    schema?: Uint8Array
  }
  export const CMsgClientGetUserStatsResponse: {
    decode(bytes: Buffer): UserStatsResponse
    toObject(
      message: UserStatsResponse,
      options: { longs: StringConstructor },
    ): UserStatsResponse
  }
  export const CInventory_GetItemDefMeta_Request: {
    encode(message: { appid: number }): { finish(): Uint8Array }
  }
  export const CInventory_GetItemDefMeta_Response: {
    decode(bytes: Buffer): { digest?: string }
  }
}
