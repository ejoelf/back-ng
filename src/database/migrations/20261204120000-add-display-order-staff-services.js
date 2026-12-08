// Los modelos Staff y Service usan display_order desde el commit 14fa459,
// pero ninguna migración versionada creaba la columna. Esta migración es
// idempotente: no falla si la columna ya fue agregada a mano en producción.
export default {
  async up(queryInterface) {
    await queryInterface.sequelize.query(
      'ALTER TABLE "staff" ADD COLUMN IF NOT EXISTS "display_order" INTEGER NOT NULL DEFAULT 0;'
    );
    await queryInterface.sequelize.query(
      'ALTER TABLE "services" ADD COLUMN IF NOT EXISTS "display_order" INTEGER NOT NULL DEFAULT 0;'
    );
  },

  async down() {
    // Sin reversión: la columna puede haber existido antes de esta migración
    // y la usan los modelos actuales.
  },
};
