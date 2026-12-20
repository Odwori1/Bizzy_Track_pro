/*<<<REGION1>>>*/
      return journalEntry;
    } catch (error) {
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Get purchase order payments
/*<<<END>>>*/
