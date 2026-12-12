export type paginationOptions = {
  limit: number;
  skip: number;
  orderBy?: string;
  order?: string;
  searchText?: string;
};

export interface PaginationMeta {
  total: number;
  hasNextPage: boolean;
}

export interface PaginatedResult<T> {
  data: T[];
  pagination: PaginationMeta;
}
