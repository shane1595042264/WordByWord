export interface Book {
  id: string
  title: string
  author: string
  totalPages: number
  /** Source format of the book. Defaults to 'pdf' for existing rows. */
  format?: 'pdf' | 'epub'
  /** The raw source file. Required for PDFs (viewer needs it); optional for EPUBs. */
  pdfBlob?: Blob
  coverImage: string | null
  structureSource: 'native' | 'ai' | 'manual' | 'epub'
  processingStatus: 'pending' | 'processing' | 'complete' | 'error'
  createdAt: number
  lastReadAt: number | null
  /** Most recently accessed section ID (for Continue Reading) */
  lastAccessedSectionId: string | null
  /** Scroll progress 0-100 at time of last access */
  lastAccessedScrollProgress: number | null
  /** Flat word index of the selected word (word-level restore) */
  lastAccessedWordIndex: number | null
  completedAt: number | null
  updatedAt: number
  /**
   * Last books.updatedAt the SERVER reported for this row, in ms. Distinct from
   * `updatedAt`, which is a browser-clock value the server never sees (sync strips it).
   * This is the only value the optimistic lock on PUT /books/:id/structure accepts.
   * Undefined until the first sync after the KAN-304 deploy. Not indexed.
   */
  serverUpdatedAt?: number
  /**
   * When THIS device last changed `title` (rename, or the upload that first linked the
   * row to its server id), in ms. A book push only carries customTitle when this is
   * past the push cursor, so a device that is merely reading can't send its stale
   * title with a newer updatedAt over a rename made elsewhere (KAN-443). Not indexed.
   */
  titleUpdatedAt?: number
  /**
   * When THIS device last wrote lastReadAt / lastAccessed*, in ms. Same rule for the
   * reading-position fields, so a rename can't roll back another device's Continue
   * Reading position (KAN-443). Undefined on rows from before it; lastReadAt stands in.
   */
  positionUpdatedAt?: number
  remoteId?: string
  catalogId?: string
  jobId?: string
}

export interface Chapter {
  id: string
  bookId: string
  title: string
  order: number
  startPage: number
  endPage: number
  updatedAt: number
}

export interface VocabEntry {
  id: string
  /** The word text (original language) */
  word: string
  /** Romanized pronunciation (e.g. IPA or pinyin) */
  pronunciation: string
  /** Single-word contextual translation in the target language */
  translation: string
  /** Target language code */
  targetLanguage: string
  /** The sentence the word appeared in */
  contextSentence: string
  /** AI explanation of why this translation was chosen (lazy loaded) */
  explanation: string | null
  /** Book title for reference */
  bookTitle: string
  /** Section title for reference */
  sectionTitle: string
  /** Page number */
  pageNumber: number
  /** Timestamp when added */
  createdAt: number
  /** Number of times reviewed */
  reviewCount: number
  /** Last reviewed timestamp */
  lastReviewedAt: number | null
  updatedAt: number
  bookId?: string
}

export interface Section {
  id: string
  chapterId: string
  bookId: string
  title: string
  order: number
  startPage: number
  endPage: number
  extractedText: string | null
  richContent?: string | null  // Mathpix Markdown (tables, formulas, formatted text)
  isRead: boolean
  readAt: number | null
  lastPageViewed: number | null  // last page user was on within this section
  scrollProgress: number | null  // 0-100 scroll percentage in scroll mode
  updatedAt: number
  // Derived index copies of isRead / scrollProgress, maintained by the Dexie
  // hooks in database.ts — never set these by hand (KAN-420).
  progressRead?: number
  progressScroll?: number
}
